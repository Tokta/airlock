import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { docker, preflight } from '../docker.js';
import { AGENTS, readAgyToken, readToken, saveAgyToken, saveToken, validateAgyToken, validateToken } from '../host.js';
import { IMAGE, agyTokenPath, runDir, stateRoot, tokenPath } from '../paths.js';
import { canPrompt, readSecret } from '../prompt.js';
import { ensurePrivateDir, isInside, kind, readRegularFile } from '../safefs.js';
import { CliError, bold, detail, info, ok, warn } from '../ui.js';

export const AUTH_HELP = `Usage: airlock auth <claude | agy> [options]

Stores the agent login pods use (your subscription plan, not API billing):

  claude
    Create a long-lived token on the host (opens the browser) with:
      claude setup-token
    then run \`airlock auth claude\` and paste it (or pipe it in: \`airlock auth claude < file\`).
    Stored in ~/.config/airlock/oauth-token (0600) and passed as CLAUDE_CODE_OAUTH_TOKEN
    to \`claude\` and \`run --agent claude\` pods only.

  agy (Google Antigravity CLI, e.g. Google AI Pro)
    Run \`airlock auth agy\` in a terminal. Airlock starts an isolated container with no
    project mounted, prints the Google sign-in URL, and saves the resulting OAuth token
    to ~/.config/airlock/agy-oauth-token (0600). Each \`agy\` or \`run --agent agy\` pod
    gets a private read-only copy; \`claude\`, \`shell\` and \`exec\` pods never see it.

Options:
  --agent A        alternative to the positional agent name (claude | agy)
  --from-env       (claude) read the token from $CLAUDE_CODE_OAUTH_TOKEN
  --from-file F    (agy) import a token file instead of running the browser sign-in
  --remove         delete the stored token for the chosen agent`;

async function readAll(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function resolveAgent(positionals, flagAgent) {
  if (positionals.length > 1) throw new CliError(`Unexpected argument "${positionals[1]}".`);
  const pos = positionals[0];
  if (pos !== undefined && flagAgent !== undefined && pos !== flagAgent) {
    throw new CliError(`Conflicting agents: "${pos}" and --agent "${flagAgent}".`);
  }
  const agent = pos ?? flagAgent ?? null;
  if (agent !== null && !AGENTS.includes(agent)) {
    throw new CliError(`Unknown agent "${agent}".`, { hint: `Use one of: ${AGENTS.join(', ')}.` });
  }
  return agent;
}

// Reads the OAuth token written inside `staging` by the auth container, refusing any symlink
// along `.gemini/antigravity-cli/antigravity-oauth-token`.
function readStagedAgyToken(staging) {
  const gemini = path.join(staging, '.gemini');
  const cli = path.join(gemini, 'antigravity-cli');
  const tokenFile = path.join(cli, 'antigravity-oauth-token');
  if (kind(gemini) !== 'dir' || kind(cli) !== 'dir' || kind(tokenFile) !== 'file') return null;
  const realStaging = fs.realpathSync(staging);
  const realToken = fs.realpathSync(tokenFile);
  if (!isInside(realToken, realStaging)) {
    throw new CliError('Antigravity auth container wrote a token path resolving outside staging. Refusing to read it.');
  }
  return readRegularFile(tokenFile, 64 * 1024);
}

async function authAgy(values) {
  if (values['from-env']) throw new CliError('--from-env is only supported for Claude (`airlock auth claude --from-env`).');
  if (values.remove) {
    fs.rmSync(agyTokenPath(), { force: true });
    ok('Antigravity login token removed.');
    return 0;
  }

  let bytes;
  if (values['from-file'] !== undefined) {
    if (!values['from-file']) throw new CliError('--from-file requires a file path.');
    bytes = readRegularFile(values['from-file'], 64 * 1024);
    if (!bytes) throw new CliError(`Cannot read ${values['from-file']}: ENOENT`);
  } else if (!process.stdin.isTTY) {
    bytes = await readAll(process.stdin);
  } else if (canPrompt()) {
    preflight();
    ensurePrivateDir(runDir());
    const authName = `airlock-auth-agy-${crypto.randomBytes(4).toString('hex')}`;
    const staging = path.join(runDir(), authName);
    if (/[:\n\r\0]/.test(staging)) throw new CliError(`Path ${JSON.stringify(staging)} contains a colon or control character; airlock can't mount it safely.`);
    ensurePrivateDir(staging);
    const args = [
      'run', '--rm', '--init', '--stop-timeout=10', '--name', authName, '-i',
      ...(process.stdout.isTTY ? ['-t'] : []),
      '--pids-limit=512',
      '--cap-drop=ALL', '--security-opt=no-new-privileges',
      '--user', `${process.getuid()}:${process.getgid()}`,
      '-e', 'HOME=/home/airlock',
      '-e', 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1',
      '-e', 'AGY_CLI_DISABLE_AUTO_UPDATE=true',
      '-v', `${staging}:/home/airlock`,
      IMAGE, 'agy', '--print', '/usage',
    ];
    info('Signing in to Antigravity in an isolated container (no project mounted)');
    detail('Open the Google URL in your browser, sign in, and paste the authorization code below.');
    let child;
    const onSignal = (sig) => child?.kill(sig);
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, onSignal);
    let code;
    try {
      child = spawn('docker', args, { stdio: 'inherit', env: process.env });
      code = await new Promise((resolve, reject) => {
        child.on('error', reject);
        child.on('exit', (c) => resolve(c ?? 1));
      });
      bytes = readStagedAgyToken(staging);
    } finally {
      for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.removeListener(sig, onSignal);
      try {
        docker(['rm', '-f', authName], { stdio: 'ignore' });
      } catch {
        // already gone
      }
      fs.rmSync(staging, { recursive: true, force: true });
    }
    if (!bytes || !bytes.toString('utf8').trim()) {
      const hint = code === 127
        ? `\`agy\` was not found in the image. Rebuild with ${bold('airlock build')} (without --no-agy).`
        : `Retry ${bold('airlock auth agy')} and paste the authorization code from the browser.`;
      throw new CliError(`Antigravity sign-in did not produce a login token (exit ${code}).`, { hint });
    }
  } else {
    throw new CliError('No terminal for interactive Antigravity sign-in.', {
      hint: `Run ${bold('airlock auth agy')} in a terminal, pipe a token in, or pass --from-file.`,
    });
  }

  const valid = validateAgyToken(bytes);
  const had = readAgyToken();
  saveAgyToken(valid);
  ok(`${had ? 'Replaced' : 'Stored'} the Antigravity login token in ${bold(agyTokenPath())}`);
  return 0;
}

export async function auth(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      agent: { type: 'string' },
      'from-env': { type: 'boolean' },
      'from-file': { type: 'string' },
      remove: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    process.stdout.write(`${AUTH_HELP}\n`);
    return 0;
  }

  const agent = resolveAgent(positionals, values.agent);
  if (!agent) {
    if (!values['from-env'] && !values['from-file'] && !values.remove) {
      process.stdout.write(`${AUTH_HELP}\n`);
      return 2;
    }
    throw new CliError('Specify an agent: `airlock auth claude` or `airlock auth agy`.');
  }
  if (agent === 'agy') return authAgy(values);

  if (values['from-file'] !== undefined) throw new CliError('--from-file is only supported for Antigravity (`airlock auth agy --from-file FILE`).');
  if (values.remove) {
    fs.rmSync(tokenPath(), { force: true });
    ok('Login token removed.');
    return 0;
  }

  let raw;
  if (values['from-env']) {
    raw = process.env.CLAUDE_CODE_OAUTH_TOKEN || '';
    if (!raw) throw new CliError('$CLAUDE_CODE_OAUTH_TOKEN is not set.');
  } else if (!process.stdin.isTTY) {
    raw = (await readAll(process.stdin)).toString('utf8');
  } else if (canPrompt()) {
    process.stderr.write(`Create a token on the host with ${bold('claude setup-token')}, then paste it here.\n`);
    raw = await readSecret('Token: ');
  } else {
    throw new CliError('No token given.', { hint: 'Pipe it in, or pass --from-env.' });
  }
  const token = validateToken(raw);
  if (!token.startsWith('sk-ant-oat')) warn('This does not look like a `claude setup-token` token (sk-ant-oat…); storing it anyway.');
  const had = readToken();
  saveToken(token);
  ok(`${had ? 'Replaced' : 'Stored'} the login token in ${bold(tokenPath())}`);

  // The pre-token design copied the host's OAuth login (with its refresh token) into a folder
  // every pod could read. It's unused now; don't leave it lying around.
  const legacy = path.join(stateRoot(), '.credentials.json');
  if (kind(legacy) !== 'missing') {
    fs.rmSync(legacy, { force: true });
    detail(`removed the old copied login ${legacy} (no longer used)`);
  }
  return 0;
}
