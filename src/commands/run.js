import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { findProjectRoot } from '../config.js';
import { AGENTS, allowedRunDirs, defaultAgent } from '../host.js';
import { launch } from '../launch.js';
import { POD_PROMPT_DIR, POD_PROMPT_FILE, hostSettingsPath } from '../paths.js';
import { createExclusive, isInside, kind, readRegularFile, realpathLoose, writeFileAtomic } from '../safefs.js';
import { CliError } from '../ui.js';

export const RUN_HELP = `Usage: airlock run (--prompt-file FILE | --prompt TEXT) [options] [-- <extra agent args>]

Runs one headless agent task in a fresh pod with --dangerously-skip-permissions:
  claude: claude --print --dangerously-skip-permissions --output-format <fmt> [--model M] [extra]
          (prompt fed on stdin; never on the command line)
  agy:    agy --dangerously-skip-permissions --disable-slash-commands --output-format <fmt>
          [--model M] --add-dir ${POD_PROMPT_DIR} [extra] --print "Read ${POD_PROMPT_FILE} ..."
          (prompt mounted read-only at ${POD_PROMPT_FILE}; never on the command line)

Options:
  --agent A              claude | agy (default: "defaultAgent" in settings.json, else claude)
  --prompt-file FILE     read the prompt from FILE
  --prompt TEXT          use TEXT as the prompt (short prompts)
  --out BASE             write BASE.out (stdout), BASE.err (stderr) and BASE.exit (exit code)
                         instead of streaming; then prints "exit=<code>"
  --model M              model id passed straight through (e.g. opus, sonnet, haiku for claude;
                         gemini-4-neon-high, gemini-4-carbon-medium, gemini-4-hydrogen-medium for agy)
  --output-format F      text (default) | json | stream-json
  --ports                publish the config's ports (off by default for headless runs)

FILE and BASE must be in the system temp dir, /tmp, or a "runDirs" entry of
~/.config/airlock/settings.json; FILE may also be inside the project, BASE may not.
Exits with the agent's exit code.`;

const MAX_PROMPT = 5 * 1024 * 1024;

// --prompt-file: a regular file in an allowed dir (or the project, which the pod sees anyway).
function readPromptFile(file, root) {
  const real = realpathLoose(file);
  const dirs = allowedRunDirs();
  if (!dirs.some((d) => isInside(real, d)) && !isInside(real, root)) {
    throw new CliError(`--prompt-file ${file} is outside the allowed folders (${dirs.join(', ')} or the project).`, {
      hint: `Put the prompt in a temp/scratchpad dir, or add its folder to "runDirs" in ${hostSettingsPath()}.`,
    });
  }
  const bytes = readRegularFile(real, MAX_PROMPT);
  if (bytes === null) throw new CliError(`Cannot read prompt file ${file}: ENOENT`);
  if (!bytes.length) throw new CliError(`Prompt file ${file} is empty.`);
  return bytes.toString('utf8');
}

// --out BASE: in an allowed dir and never inside the project, where a pod could pre-plant
// symlinks at BASE.out/.err/.exit to make the host overwrite files of its choosing.
function checkOutBase(base, root) {
  const real = realpathLoose(base);
  const dirs = allowedRunDirs();
  if (isInside(real, root)) throw new CliError(`--out ${base} is inside the project, which the pod can write. Use a temp/scratchpad dir.`);
  if (!dirs.some((d) => isInside(real, d))) {
    throw new CliError(`--out ${base} is outside the allowed folders (${dirs.join(', ')}).`, {
      hint: `Use a temp/scratchpad dir, or add its folder to "runDirs" in ${hostSettingsPath()}.`,
    });
  }
  return real;
}

export async function run(argv) {
  const sep = argv.indexOf('--');
  const own = sep === -1 ? argv : argv.slice(0, sep);
  const extra = sep === -1 ? [] : argv.slice(sep + 1);

  const { values, positionals } = parseArgs({
    args: own,
    allowPositionals: true,
    options: {
      agent: { type: 'string' },
      'prompt-file': { type: 'string' },
      prompt: { type: 'string' },
      out: { type: 'string' },
      model: { type: 'string' },
      'output-format': { type: 'string', default: 'text' },
      ports: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    process.stdout.write(`${RUN_HELP}\n`);
    return 0;
  }
  if (positionals.length) {
    throw new CliError(`Unexpected argument "${positionals[0]}".`, { hint: 'Pass extra agent arguments after "--".' });
  }
  const agent = values.agent ?? defaultAgent();
  if (!AGENTS.includes(agent)) {
    throw new CliError(`Unknown agent "${agent}".`, { hint: `Use --agent with one of: ${AGENTS.join(', ')}.` });
  }
  if ((values['prompt-file'] === undefined) === (values.prompt === undefined)) throw new CliError('Pass exactly one of --prompt-file or --prompt.');

  const { root } = findProjectRoot();
  const prompt = values.prompt ?? readPromptFile(values['prompt-file'], root);
  if (!prompt.trim()) throw new CliError('The prompt is empty.');

  let command;
  let common;
  if (agent === 'claude') {
    command = ['claude', '--print', '--dangerously-skip-permissions', '--output-format', values['output-format']];
    if (values.model) command.push('--model', values.model);
    command.push(...extra);
    // The prompt always goes over stdin (from a private host-only file), never on the command line
    // where the host's process list would show it.
    common = { mode: 'run', command, agent: 'claude', publishPorts: values.ports, stdinText: prompt };
  } else {
    // `agy --print` takes the prompt as a flag argument (and consumes the next token even if it's a
    // flag), and does not read plain-text prompts from stdin. Mount the prompt read-only in a
    // private dir and put `--print` strictly last so extra flags are never swallowed and large
    // prompts never hit ARG_MAX or the host process list. Do not pass `--sandbox` inside Docker.
    command = ['agy', '--dangerously-skip-permissions', '--disable-slash-commands', '--output-format', values['output-format']];
    if (values.model) command.push('--model', values.model);
    command.push('--add-dir', POD_PROMPT_DIR, ...extra);
    command.push('--print', `Read ${POD_PROMPT_FILE} in full and follow every instruction inside it.`);
    common = { mode: 'run', command, agent: 'agy', publishPorts: values.ports, promptFileText: prompt };
  }

  if (!values.out) return launch({ ...common, stdio: ['ignore', 'inherit', 'inherit'] });

  const base = checkOutBase(values.out, root);
  fs.mkdirSync(path.dirname(base), { recursive: true });
  if (kind(`${base}.exit`) !== 'missing') fs.rmSync(`${base}.exit`, { force: true }); // stale = looks finished
  const outFd = createExclusive(`${base}.out`);
  const errFd = createExclusive(`${base}.err`);
  let code;
  try {
    code = await launch({ ...common, stdio: ['ignore', outFd, errFd] });
  } catch (e) {
    // Record launcher failures where the caller will look for them.
    fs.writeSync(errFd, `airlock: ${e.message}\n${e.hint ? `${e.hint}\n` : ''}`);
    code = e.exitCode ?? 1;
    throw e;
  } finally {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
    if (code !== undefined) {
      writeFileAtomic(`${base}.exit`, `${code}\n`, 0o644);
      process.stdout.write(`exit=${code}\n`); // also when the launcher itself failed
    }
  }
  return code;
}
