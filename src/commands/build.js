import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { parseArgs } from 'node:util';
import { docker, dockerfileHash, imageId } from '../docker.js';
import { IMAGE, LABEL_DOCKERFILE, PKG_DIR, hostDir, imageIdPath } from '../paths.js';
import { ensurePrivateDir, writeFileAtomic } from '../safefs.js';
import { CliError, bold, detail, info, ok } from '../ui.js';

export const BUILD_HELP = `Usage: airlock build [--claude-version X.Y.Z] [--keep-agy] [--no-agy]

Builds (or rebuilds) the local '${IMAGE}' image: Node + git + gh + jq + pnpm + Claude Code + Antigravity CLI (agy).
Re-run it to pick up new Claude Code and Antigravity CLI releases.

Options:
  --claude-version V   pin a Claude Code version (default: latest, or $CLAUDE_CODE_VERSION)
  --keep-agy           reuse the cached Antigravity CLI layer instead of refetching it
  --no-agy             skip installing the Antigravity CLI (smaller image)`;

export async function build(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      'claude-version': { type: 'string', default: process.env.CLAUDE_CODE_VERSION || 'latest' },
      'keep-agy': { type: 'boolean', default: false },
      'no-agy': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    process.stdout.write(`${BUILD_HELP}\n`);
    return 0;
  }
  if (docker(['info'], { stdio: 'ignore' }).status !== 0) throw new CliError('Docker daemon is not running.');

  const version = values['claude-version'];
  const installAgy = !values['no-agy'];
  // `agy` builds in its own stage, so busting AGY_CACHEBUST refreshes `agy` even when Claude is
  // pinned (without invalidating Claude's cached npm layer). Pass --keep-agy to reuse the cached
  // `agy` stage.
  const bust = Date.now();
  const args = ['build', '--progress=plain', '--build-arg', `CLAUDE_CODE_VERSION=${version}`, '--build-arg', `INSTALL_AGY=${installAgy ? '1' : '0'}`];
  if (version === 'latest') args.push('--build-arg', `CACHEBUST=${bust}`);
  if (installAgy && !values['keep-agy']) args.push('--build-arg', `AGY_CACHEBUST=${bust}`);
  // The Dockerfile hash label lets every launch warn when the image predates the current Dockerfile.
  args.push('--label', `${LABEL_DOCKERFILE}=${dockerfileHash()}`, '-t', IMAGE, PKG_DIR);

  const agyLabel = !installAgy ? ', without agy' : (values['keep-agy'] ? ', agy cached' : ', agy latest');
  info(`Building image '${IMAGE}' (claude-code ${version}${agyLabel})`);
  const code = await new Promise((resolve, reject) => {
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    // Dim + indent the build log; strip docker's own ANSI codes so they don't fight the dimming.
    for (const stream of [child.stdout, child.stderr]) {
      readline.createInterface({ input: stream }).on('line', (line) => detail(line.replace(/\x1b\[[0-9;]*m/g, '')));
    }
    child.on('error', reject);
    child.on('close', (c) => resolve(c ?? 1));
  });
  if (code !== 0) throw new CliError(`docker build failed (exit ${code}).`);
  // Record the exact image ID: launches refuse a 'airlock' tag that points anywhere else.
  ensurePrivateDir(hostDir());
  writeFileAtomic(imageIdPath(), `${imageId()}\n`);
  ok(`Image '${IMAGE}' built`);

  const cv = docker(['run', '--rm', IMAGE, 'claude', '--version']);
  if (cv.status === 0) detail(`claude-code: ${cv.stdout.trim()}`);
  if (installAgy) {
    const av = docker(['run', '--rm', IMAGE, 'agy', '--version']);
    if (av.status === 0) detail(`agy: ${av.stdout.trim()}`);
  }

  info('Next steps');
  process.stderr.write(`  ${bold('claude setup-token')}  on the host, then ${bold('airlock auth claude')} for Claude (once)\n`);
  if (installAgy) process.stderr.write(`  ${bold('airlock auth agy')}    sign in to Google Antigravity in an isolated container (once)\n`);
  process.stderr.write(`  ${bold('airlock init')}        add an airlock.config.json to a project (optional)\n`);
  process.stderr.write(`  ${bold('airlock')}             shell in the pod for the current project\n`);
  return 0;
}
