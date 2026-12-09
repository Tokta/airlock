import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import {
  assertSafeRoot, findProjectRoot, isTrusted, loadConfig, newReadOnly, shimsOffWarning, trust, validateResources,
} from './config.js';
import { assertNetwork, buildRunArgs, docker, preflight } from './docker.js';
import { readAgyToken, readToken } from './host.js';
import { getSecret, secretValueError, supported } from './keychain.js';
import {
  POD_CACHE_DIR, agyPodsDir, agyProjectStateDir, podsDir, projectStateDir, runDir, stateRoot,
} from './paths.js';
import { allocatePorts } from './ports.js';
import { canPrompt, confirm } from './prompt.js';
import {
  beginRun, protectedMounts, snapshotMissing, sweepPending, sweepRecord,
} from './protect.js';
import { ensurePrivateDir, isInside, kind, readRegularFile, writeFileAtomic } from './safefs.js';
import { CliError, bold, clean, detail, info, warn } from './ui.js';

const WATCHDOG = path.join(path.dirname(fileURLToPath(import.meta.url)), 'watchdog.js');

// Whether a container with this exact name exists in any state (created, running, exiting).
// Errs on "yes" when Docker can't answer, so a live pod's record is never swept by mistake.
export function containerExists(name) {
  try {
    const res = docker(['ps', '-a', '-q', '--filter', `name=^${name}$`]);
    return res.status !== 0 || res.stdout.trim() !== '';
  } catch {
    return true;
  }
}

export function podName(root) {
  const slug = path.basename(root).toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^[-.]+/, '').slice(0, 30) || 'project';
  return `airlock-${slug}-${crypto.randomBytes(3).toString('hex')}`;
}

// Host overrides from the old per-project scripts. They can only narrow or cap, and are validated.
function applyEnvOverrides(config) {
  const resources = { ...config.resources };
  if (process.env.PIDS) resources.pids = process.env.PIDS;
  if (process.env.MEMORY) resources.memory = process.env.MEMORY;
  if (process.env.CPUS) resources.cpus = process.env.CPUS;
  validateResources(resources, 'PIDS/MEMORY/CPUS');
  if (process.env.NET && process.env.NET !== 'none') throw new CliError('NET only accepts "none".');
  const network = process.env.NET === 'none' ? 'none' : config.network;
  return { ...config, resources, network };
}

// A config is honoured only once you have approved its exact bytes. Interactive launches ask;
// unattended ones (no terminal — e.g. an orchestrating agent) fail closed.
async function ensureTrusted(root, config) {
  if (!config.file || isTrusted(root, config.hash)) return;
  if (!canPrompt()) {
    throw new CliError(`${config.file} is new or has changed since you approved it.`, {
      hint: `Review it (a pod can edit it), then run ${bold('airlock trust')} in a terminal. Unattended runs never approve configs.`,
    });
  }
  warn(`${config.file} is new or has changed since you approved it. A pod can edit this file, so review it:`);
  process.stderr.write(`\n${clean(config.text.trimEnd(), '\n\t')}\n\n`);
  const off = shimsOffWarning(root, config);
  if (off) warn(off);
  const added = newReadOnly(root, config);
  if (added.length) warn(`New "readOnly" paths: ${added.map((r) => clean(r)).join(', ')}. Approving the config also approves their content as it is now, for your host to run; a pod may have written it. Review them (git diff) first.`);
  if (!(await confirm('Trust this config for this project?'))) throw new CliError('Config not trusted; not starting the pod.');
  trust(root, config.hash, { shims: !!config.shims, readOnly: config.readOnly });
}

// This project's Claude state dir (sessions, settings, .claude.json). The pod can write anything in
// it, so we only ever (re)create files by rename and never read them back.
function ensureProjectState(root) {
  ensurePrivateDir(stateRoot());
  ensurePrivateDir(podsDir());
  const dir = projectStateDir(root);
  ensurePrivateDir(dir);
  const cj = path.join(dir, '.claude.json');
  if (kind(cj) !== 'file') {
    fs.rmSync(cj, { recursive: true, force: true }); // a symlink is removed itself, not its target
    // Skip the first-run wizard: its login picker would start the broken in-container browser flow.
    writeFileAtomic(cj, `${JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark' }, null, 2)}\n`);
  }
  return dir;
}

// This project's Antigravity CLI state dirs (`~/.gemini` and `~/.gemini/antigravity-cli`, mounted
// ONLY into `agy` pods). They are siblings under an unmounted parent so both are mount roots: a pod
// can never swap `antigravity-cli` for a symlink on the host, and seed files live at depth 1 where
// atomic rename is safe. The real OAuth token never rests here: when `hasToken` is true we keep an
// empty placeholder file as the bind-mount target for the private per-run read-only copy.
function ensureAgyProjectState(root, { hasToken }) {
  ensurePrivateDir(stateRoot());
  ensurePrivateDir(agyPodsDir());
  const base = agyProjectStateDir(root);
  ensurePrivateDir(base);
  const agyStateDir = path.join(base, 'gemini');
  const agyCliDir = path.join(base, 'antigravity-cli');
  ensurePrivateDir(agyStateDir);
  ensurePrivateDir(agyCliDir);
  const settings = path.join(agyCliDir, 'settings.json');
  const sk = kind(settings);
  if (sk !== 'file') {
    if (sk === 'dir') fs.rmSync(settings, { recursive: true, force: true });
    writeFileAtomic(settings, `${JSON.stringify({ trustedWorkspaces: [root], enableTerminalSandbox: false }, null, 2)}\n`);
  }
  const placeholder = path.join(agyCliDir, 'antigravity-oauth-token');
  let pst = null;
  try {
    pst = fs.lstatSync(placeholder);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  if (hasToken) {
    if (!pst || !pst.isFile() || pst.size !== 0) {
      if (pst?.isDirectory()) fs.rmSync(placeholder, { recursive: true, force: true });
      writeFileAtomic(placeholder, '');
    }
  } else if (pst) {
    fs.rmSync(placeholder, { recursive: true, force: true });
  }
  return { agyStateDir, agyCliDir };
}

// The host's global git identity, so agents can commit without touching the (read-only) repo
// config. Written as a global gitconfig in the pod's state dir: lower precedence than the repo's
// own config, so a per-repo identity still wins.
function writeGitIdentity(stateDir) {
  const get = (key) => {
    const res = spawnSync('git', ['config', '--global', '--get', key], { encoding: 'utf8' });
    const v = res.status === 0 ? res.stdout.trim() : '';
    return /^[^\n\r\0]{1,200}$/.test(v) ? v : '';
  };
  const quote = (v) => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  const name = get('user.name');
  const email = get('user.email');
  const lines = ['# Written by airlock on every launch.'];
  if (name || email) lines.push('[user]');
  if (name) lines.push(`\tname = ${quote(name)}`);
  if (email) lines.push(`\temail = ${quote(email)}`);
  writeFileAtomic(path.join(stateDir, 'gitconfig'), `${lines.join('\n')}\n`, 0o644);
}

// Package-manager caches that outlive a pod (HOME in the pod is ephemeral): corepack's downloads,
// the pnpm store and metadata cache, and the npm cache, under the project's state dir. They are
// pod-writable, so a pod can poison them, but only for later pods of the same project, which
// already share its working tree and node_modules (an `exec` pod with the project's secrets
// among them, see readSecrets). The host never reads them.
// pnpm 11+ reads pnpm_config_*. pnpm 10 and older read the store from npm_config_store_dir,
// which makes npm warn about an unknown setting on every run, so it is only set when the
// project's package.json pins such a pnpm. That file is pod-writable, but it only picks which of
// two pod-side names is set. The config's `env` can override any of these.
function cacheEnv(root) {
  const env = {
    COREPACK_HOME: `${POD_CACHE_DIR}/corepack`,
    pnpm_config_store_dir: `${POD_CACHE_DIR}/pnpm-store`,
    pnpm_config_cache_dir: `${POD_CACHE_DIR}/pnpm-cache`,
    npm_config_cache: `${POD_CACHE_DIR}/npm`,
  };
  let pm = '';
  try {
    pm = JSON.parse(readRegularFile(path.join(root, 'package.json'), 1024 * 1024)?.toString('utf8') || '{}').packageManager;
  } catch {
    // no package.json, or not one we can read: pnpm 11+ settings only
  }
  const major = typeof pm === 'string' ? /^pnpm@(\d+)\./.exec(pm)?.[1] : null;
  return { env, oldPnpm: !!major && Number(major) <= 10 };
}

// The pod's env-file variables: caches, then the config's env (which may move a cache), then what
// the launcher always sets. pnpm 10 only reads npm_config_store_dir, so it follows the final
// pnpm_config_store_dir unless the config sets it itself.
function podEnvFor(root, configEnv) {
  const { env, oldPnpm } = cacheEnv(root);
  const merged = { ...env, ...configEnv, GIT_CONFIG_GLOBAL: '/home/airlock/.claude/gitconfig' };
  if (oldPnpm && !Object.hasOwn(configEnv, 'npm_config_store_dir')) merged.npm_config_store_dir = merged.pnpm_config_store_dir;
  return merged;
}

// The config's secrets from the keychain, for shell and exec pods only: a prompt-injected agent
// with an open network is exactly what should not hold the app's keys (and ANTHROPIC_API_KEY in
// Claude's env would switch it to API billing). One that is missing or can't be read is skipped
// with a warning, so the app runs as it does without the key.
function readSecrets(root, names, isAgent, command) {
  if (!names.length || isAgent) return {};
  if (!supported()) {
    warn(`keychain secrets are macOS-only for now; not passing ${names.join(', ')}.`);
    return {};
  }
  const out = {};
  for (const name of names) {
    let error;
    try {
      const value = getSecret(root, name);
      error = value === null ? 'is not stored' : secretValueError(value);
      if (!error) out[name] = value;
    } catch (e) {
      if (!(e instanceof CliError)) throw e;
      error = `can't be read (${e.message})`;
    }
    if (error) warn(`secret ${name} ${error}; starting without it (${bold(`airlock secret set ${name}`)}).`);
  }
  // `exec claude` / `exec agy` is not an agent pod as far as the launcher knows: say where the keys
  // are going. Only a direct invocation is caught (not `npx claude` or `bash -c ...`); the docs and
  // guide tell agents to use `airlock run` instead.
  const bin = path.basename(command[0] || '');
  if (Object.keys(out).length && bin === 'claude') {
    warn(`this pod runs claude with the project's secrets (${Object.keys(out).join(', ')})${out.ANTHROPIC_API_KEY ? '; ANTHROPIC_API_KEY bills it to the API' : ''}. Use ${bold('airlock claude')} for an agent.`);
  } else if (Object.keys(out).length && bin === 'agy') {
    const apiKey = out.GEMINI_API_KEY ? 'GEMINI_API_KEY' : (out.GOOGLE_API_KEY ? 'GOOGLE_API_KEY' : '');
    warn(`this pod runs agy with the project's secrets (${Object.keys(out).join(', ')})${apiKey ? `; ${apiKey} can bill to the API` : ''}. Use ${bold('airlock agy')} for an agent.`);
  }
  return out;
}

// Whether our own stdin is a pipe, a file or a socket (`echo x | airlock exec cat`, a hook fed
// JSON): docker forwards it only with -i. Not /dev/null or a closed stdin.
function stdinCarriesData() {
  try {
    const st = fs.fstatSync(0);
    return st.isFIFO() || st.isFile() || st.isSocket();
  } catch {
    return false;
  }
}

// Docker --env-file content. Values can't contain newlines (config.js and host.js reject them).
function envFileContent(env) {
  return Object.entries(env).map(([k, v]) => `${k}=${v}\n`).join('');
}

// Starts a pod for the project containing `cwd` and resolves to the exit code of `command`.
//   mode            label value shown by `airlock ps` (shell | claude | agy | exec | run)
//   agent           'claude' | 'agy' | null — passes only that agent's login (and never project secrets)
//   usesClaude      legacy alias for agent: 'claude'
//   publishPorts    publish the config's ports on loopback (fixed ones on their own number)
//   ownFixedPorts   publish fixed ports as themselves (exec, shell); agent pods get random ones
//   stdio           [stdin, stdout, stderr] for the docker client ('inherit' or fds)
//   stdinText       feed this text on the pod's stdin (via a private file, never argv)
//   promptFileText  mount this text read-only at /run/airlock/prompt/prompt.md (for `agy`, never argv)
//   secrets         pass the config's keychain secrets (shell/exec); false for shim-started pods
//   quiet           no banner (pod name, project, ports): for shimmed commands; warnings still show
export async function launch({
  mode, command, cwd = process.cwd(), agent = null, usesClaude = false, publishPorts, ownFixedPorts = false,
  stdio = 'inherit', stdinText = null, promptFileText = null, secrets: withSecrets = true, quiet = false,
}) {
  const resolvedAgent = agent ?? (usesClaude ? 'claude' : null);
  const isAgent = resolvedAgent !== null;

  const { root, configPath } = findProjectRoot(cwd);
  assertSafeRoot(root);
  const config = applyEnvOverrides(loadConfig({ root, configPath }));
  await ensureTrusted(root, config);

  preflight();
  assertNetwork(config.network);

  const stateDir = ensureProjectState(root);
  writeGitIdentity(stateDir);
  // Quarantine what earlier runs' pods planted if their launcher never got to (see protect.js),
  // before deciding what's protected: a leftover must not pass for a file of yours.
  sweepPending(root, containerExists);
  const { pinned, readOnly } = protectedMounts(root, config.readOnly);

  // Only pods that run a specific agent get that agent's login: anything in the pod can read it,
  // and `shell`/`exec` pods (or the other agent) have no use for it.
  const token = resolvedAgent === 'claude' ? readToken() : null;
  if (resolvedAgent === 'claude' && !token) warn(`No login token. Run ${bold('airlock auth claude')} first.`);
  const agyToken = resolvedAgent === 'agy' ? readAgyToken() : null;
  if (resolvedAgent === 'agy' && !agyToken) warn(`No Antigravity login token. Run ${bold('airlock auth agy')} first.`);
  const agyDirs = resolvedAgent === 'agy' ? ensureAgyProjectState(root, { hasToken: !!agyToken }) : { agyStateDir: null, agyCliDir: null };

  let ports = [];
  if (publishPorts && config.ports.length) {
    if (config.network === 'none') warn('Network is "none": not publishing any ports.');
    else ports = await allocatePorts(config.ports, { ownFixed: ownFixedPorts, busyHint: `airlock ${mode} --no-ports` });
  }

  const name = podName(root);
  ensurePrivateDir(runDir());
  const priv = path.join(runDir(), name);
  ensurePrivateDir(priv);

  let io = Array.isArray(stdio) ? [...stdio] : [stdio, stdio, stdio];
  let openedStdin = false;
  let watchdog = null;
  let runStarted = false;
  let child;
  const onSignal = (sig) => child?.kill(sig);

  try {
    const secrets = withSecrets ? readSecrets(root, config.secrets, isAgent, command) : {};
    const podEnv = { ...podEnvFor(root, config.env), ...secrets };
    if (token) podEnv.CLAUDE_CODE_OAUTH_TOKEN = token;
    if (resolvedAgent === 'agy') {
      podEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
      podEnv.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
    }
    const envFile = path.join(priv, 'env');
    writeFileAtomic(envFile, envFileContent(podEnv));

    let agyTokenFile = null;
    if (agyToken) {
      agyTokenFile = path.join(priv, 'agy-oauth-token');
      writeFileAtomic(agyTokenFile, agyToken, 0o400);
    }

    let promptDir = null;
    if (promptFileText !== null) {
      // Dedicated subfolder so `priv` itself (which holds `env` and tokens) is never mounted.
      promptDir = path.join(priv, 'prompt');
      ensurePrivateDir(promptDir);
      writeFileAtomic(path.join(promptDir, 'prompt.md'), promptFileText, 0o400);
    }

    if (stdinText !== null) {
      const promptFile = path.join(priv, 'stdin');
      writeFileAtomic(promptFile, stdinText);
      io[0] = fs.openSync(promptFile, 'r');
      openedStdin = true;
    }

    const [stdin, stdout] = io;
    const stdinTty = stdin === 'inherit' ? !!process.stdin.isTTY : false;
    const stdoutTty = stdout === 'inherit' ? !!process.stdout.isTTY : false;
    // -i whenever stdin carries something (a terminal, a pipe, a file, a prompt file); -t only for a
    // real terminal on both ends — passing -t with piped input makes docker fail.
    const interactive = stdinTty || (stdin === 'inherit' ? stdinCarriesData() : stdin !== 'ignore');
    const tty = stdinTty && stdoutTty;

    const realCwd = fs.realpathSync(cwd);
    const workdir = isInside(realCwd, root) ? realCwd : root;

    const args = buildRunArgs({
      name, mode, root, workdir, stateDir,
      agyStateDir: agyDirs.agyStateDir, agyCliDir: agyDirs.agyCliDir, agyTokenFile, promptDir,
      uid: process.getuid(), gid: process.getgid(),
      interactive, tty, envFile,
      ports, network: config.network, pinned, readOnly, resources: config.resources,
      command,
    });

    if (!quiet) {
      info(`airlock ${name}`);
      detail(`project: ${clean(root)}${configPath ? '' : ' (no airlock.config.json)'}`);
      if (config.network) detail(`network: ${config.network}`);
      if (Object.keys(secrets).length) detail(`secrets from the keychain: ${Object.keys(secrets).join(', ')}`);
      for (const { container, host } of ports) detail(`port ${container} → http://127.0.0.1:${host}`);
    }
    if (mode === 'shell') {
      const how = secrets.ANTHROPIC_API_KEY ? 'would run on ANTHROPIC_API_KEY (API billing) with the project\'s secrets' : 'is not logged in';
      const geminiKey = secrets.GEMINI_API_KEY || secrets.GOOGLE_API_KEY ? ` (note: ${secrets.GEMINI_API_KEY ? 'GEMINI_API_KEY' : 'GOOGLE_API_KEY'} is set in this pod)` : '';
      detail(`login: none in this pod, so \`claude\` here ${how}; use ${bold('airlock claude')} or ${bold('airlock agy')}${geminiKey}`);
    }

    // The watchdog first: from the moment files are locked, something must be there to unlock them
    // if this launcher dies (Ctrl-C now, a crash). With no record yet it has nothing to sweep.
    watchdog = spawn(process.execPath, [WATCHDOG, name, priv], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
    watchdog.stdin.on('error', () => {});
    watchdog.stdin.unref?.();
    watchdog.unref();
    const run = beginRun(root, name, { missing: snapshotMissing(root, config.readOnly, readOnly), readOnly, extra: config.readOnly });
    runStarted = true;
    if (run.locked.length && !quiet) {
      detail(`locked until the pod exits (host edits to them fail meanwhile): ${run.locked.map((p) => clean(path.relative(root, p))).join(', ')}`);
    }

    // Forward signals to the docker client, whose sig-proxy passes them to the pod, and keep running
    // until docker exits. Signals may target the launcher alone (an agent harness killing its
    // child), so relying on the terminal's process-group delivery isn't enough.
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, onSignal);

    child = spawn('docker', args, { stdio: io, env: process.env });
    return await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (code, signal) => resolve(code ?? 128 + (os.constants.signals[signal] || 0)));
    });
  } finally {
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.removeListener(sig, onSignal);
    if (openedStdin && typeof io[0] === 'number') fs.closeSync(io[0]);
    fs.rmSync(priv, { recursive: true, force: true });
    if (runStarted) {
      // The docker client can die while its container runs on (killed alone, out of memory).
      // Unlocking or restoring then would hand the files back to a live pod: leave that to the
      // watchdog, which stops the container first.
      try {
        docker(['rm', '-f', name], { stdio: 'ignore' });
      } catch {
        // containerExists answers "yes" when Docker can't be asked
      }
      if (containerExists(name)) {
        warn(`${name} may still be running. The watchdog stops it, then unlocks and checks its files.`);
        watchdog?.stdin.end();
      } else {
        sweepRecord(name);
        watchdog?.stdin.end('done');
      }
    } else if (watchdog) {
      watchdog.stdin.end('done');
    }
  }
}
