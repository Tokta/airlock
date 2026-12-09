#!/usr/bin/env node
// Stand-in for the docker CLI in tests: the suite puts a `docker` symlink to this file first on
// PATH. Answers the launcher's probes, and for `run` records its argv, the --env-file contents and
// its own environment, appends FAKE_APPEND's text to its file (`<file>\n<text>`, standing in for a
// pod writing it), echoes stdin to stdout, and exits with FAKE_EXIT.
import fs from 'node:fs';

const args = process.argv.slice(2);
const log = process.env.FAKE_LOG;
const record = (entry) => log && fs.appendFileSync(log, `${JSON.stringify(entry)}\n`);

const [cmd, sub] = args;
if (cmd === 'info' || cmd === 'stop') process.exit(0);
if (cmd === 'ps' && !args.includes('-a')) {
  // FAKE_PS: the names of running pods, one per line.
  process.stdout.write(process.env.FAKE_PS || '');
  process.exit(0);
}
if (cmd === 'image' && sub === 'ls') {
  process.stdout.write(`${process.env.FAKE_IMAGE_ID || 'sha256:fake'}\n`);
  process.exit(0);
}
if (cmd === 'image' && sub === 'inspect') {
  process.stdout.write(`${process.env.FAKE_IMAGE_HASH || ''}\n`);
  process.exit(0);
}
if (cmd === 'network' && sub === 'inspect') {
  if (process.env.FAKE_NO_NETWORK) process.exit(1);
  process.stdout.write(`${process.env.FAKE_NET_DRIVER || 'bridge'}\n`);
  process.exit(0);
}
if (cmd !== 'run') process.exit(0);

const envFile = args[args.indexOf('--env-file') + 1];
const mounts = args.filter((_, i) => args[i - 1] === '-v');
const promptMount = mounts.find((m) => m.endsWith(':/run/airlock/prompt:ro'));
const agyTokenMount = mounts.find((m) => m.endsWith(':/home/airlock/.gemini/antigravity-cli/antigravity-oauth-token:ro'));
const promptDirHost = promptMount ? promptMount.split(':')[0] : null;
const agyTokenHost = agyTokenMount ? agyTokenMount.split(':')[0] : null;
const promptContent = promptDirHost ? fs.readFileSync(`${promptDirHost}/prompt.md`, 'utf8') : null;
const promptEntries = promptDirHost ? fs.readdirSync(promptDirHost).sort() : null;
const promptMode = promptDirHost ? fs.statSync(`${promptDirHost}/prompt.md`).mode & 0o777 : null;
const agyTokenContent = agyTokenHost ? fs.readFileSync(agyTokenHost, 'utf8') : null;
const agyTokenMode = agyTokenHost ? fs.statSync(agyTokenHost).mode & 0o777 : null;
record({
  args,
  envFile: args.includes('--env-file') ? fs.readFileSync(envFile, 'utf8') : null,
  clientEnvPath: process.env.PATH,
  promptContent,
  promptEntries,
  promptMode,
  agyTokenContent,
  agyTokenMode,
});

if (process.env.FAKE_APPEND) {
  const [file, text] = process.env.FAKE_APPEND.split('\n');
  try {
    fs.appendFileSync(file, text);
  } catch (e) {
    process.stderr.write(`fake-append:${e.code}\n`);
  }
}

let input = '';
try {
  input = fs.readFileSync(0, 'utf8');
} catch {
  // no stdin
}
process.stdout.write(`stdin:${input}`);
process.stderr.write('fake-stderr\n');
process.exit(Number(process.env.FAKE_EXIT || 0));
