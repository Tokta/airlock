# Airlock reference

Full reference for airlock. For the short version, see the [README](../README.md); for setting up a project (Docker network, ports, env, agent permissions), see [INTEGRATION.md](../INTEGRATION.md).

## Contents

- [Install](#install)
- [Commands](#commands)
- [Project root and config](#project-root-and-config)
- [Ports](#ports)
- [Login](#login)
- [Secrets](#secrets)
- [Host shims](#host-shims)
- [Running several pods](#running-several-pods)
- [Updating or pinning Claude Code](#updating-or-pinning-claude-code)
- [Security model](#security-model)
- [Reference](#reference)

## Install

Requirements: **Docker** (Desktop, OrbStack, Colima or Engine), **Node.js 20+**, and a Claude and/or Google Antigravity subscription.

```sh
npm install -g /path/to/airlock    # or: cd /path/to/airlock && npm link
airlock build
claude setup-token && airlock auth claude
airlock auth agy                   # Google Antigravity (optional)
airlock doctor                     # checks everything
```

`npm install -g <folder>` symlinks the folder, so a `git pull` in the clone updates the command immediately. The package is marked `private`, so it can't be published by accident. When the Dockerfile changes, launches warn you to re-run `airlock build`.

## Commands

| Command | What it does |
|---|---|
| `airlock` / `airlock shell [--no-ports]` | bash shell in the pod |
| `airlock claude [args…]` | Claude Code in the pod; args passed through unchanged |
| `airlock agy [args…]` | Antigravity CLI (`agy`) in the pod; args passed through unchanged |
| `airlock exec [--no-ports] <cmd> [args…]` | any command in the pod, e.g. `airlock exec pnpm dev`; `--no-ports` for commands that serve nothing (`exec --no-ports pnpm test`) |
| `airlock run …` | headless agent task (`--agent claude\|agy`) with `--dangerously-skip-permissions` (below) |
| `airlock build [--claude-version V] [--keep-agy] [--no-agy]` | build or rebuild the image |
| `airlock auth <claude\|agy> [--from-env] [--from-file F] [--remove]` | store a Claude setup-token or run the Antigravity browser OAuth sign-in |
| `airlock init` | create (and trust) `airlock.config.json` for the current project |
| `airlock shims` | write launchers so `pnpm`, `npm`, `node` & co. run in a pod in projects that opted in (see [Host shims](#host-shims)) |
| `airlock secret set NAME` / `list` / `rm NAME` | this project's API keys in the macOS keychain, for `shell` and `exec` pods (see [Secrets](#secrets)) |
| `airlock trust` | review and approve a new or changed `airlock.config.json` |
| `airlock ps [--all]` / `airlock stop [NAME…] [--all]` | list / stop running pods |
| `airlock guide` | briefing for AI agents (how to delegate, read results, handle errors) + status of this project; read-only |
| `airlock doctor` | check Docker, image, login and project config |
| `airlock uninstall [--yes]` | remove the image and all airlock state |
| `airlock migrate` | once, after the rename: move a setup made as claude-pod (see [Coming from claude-pod](#coming-from-claude-pod)) |

Every command has `--help`. Launcher messages go to **stderr**, so stdout carries only what runs in the pod.

### `airlock run`

One command, no shell plumbing — designed for agents that orchestrate other agents:

```sh
airlock run --model opus --prompt-file /abs/scratchpad/step-6b1.md --out /abs/scratchpad/impl-6b1
airlock run --agent agy --model gemini-4-neon-high --prompt-file /abs/scratchpad/step-6b1.md --out /abs/scratchpad/impl-6b1
```

- `--agent claude|agy` selects the agent (default: `defaultAgent` in `~/.config/airlock/settings.json`, else `claude`).
- For `claude`: runs `claude --print --dangerously-skip-permissions --output-format text [--model …]` and feeds the prompt on stdin (never on the command line).
- For `agy`: runs `agy --dangerously-skip-permissions --disable-slash-commands --output-format text [--model …] --add-dir /run/airlock/prompt [extra] --print "Read /run/airlock/prompt/prompt.md …"` with the prompt mounted read-only at `/run/airlock/prompt/prompt.md` (never on the command line, no `ARG_MAX` limit, no nested `--sandbox`).
- With `--out BASE`: writes `BASE.out`, `BASE.err`, `BASE.exit`, then prints `exit=<code>`. Without it, streams to stdout/stderr.
- Exits with the agent's exit code.
- `--prompt TEXT` for short prompts, `--output-format text|json|stream-json`, `--ports` to publish the config's ports; anything after `--` goes to the agent verbatim (e.g. `-- --max-turns 30` for Claude, `-- --effort high --print-timeout 15m` for `agy`).
- `--prompt-file` and `--out` must be in the system temp dir, `/tmp`, `/var/tmp` (agent scratchpads live there) or a `runDirs` entry of `~/.config/airlock/settings.json`. `--prompt-file` may also be in the project; `--out` may not.

Because it's a single plain command, one permission rule covers every way an agent calls it — see [INTEGRATION.md](../INTEGRATION.md#2-agent-permissions).

## Project root and config

The folder mounted into the pod is found the way git finds `.git`, so launching from a subfolder or after a `cd` gives the same result:

1. the nearest folder (walking up) containing `airlock.config.json`;
2. else the nearest git root.

It must be a project: airlock refuses `/`, your home directory, anything containing your home directory, folders that look like a home (`.ssh`, `.aws`, `.gnupg`), and folders with neither `.git` nor a config. It's mounted at its **real path**, so file paths in logs and stack traces match between host and pod.

`airlock.config.json` is optional:

```json
{
  "network": "my-app_default",
  "ports": [3000, 3131],
  "envFile": ".env",
  "env": {
    "HOST": "0.0.0.0",
    "DATABASE_URL": "postgresql://app:${POSTGRES_PASSWORD}@postgres:5432/app"
  },
  "resources": { "pids": 4096, "memory": "4g", "cpus": 2 },
  "readOnly": ["scripts", "package.json", "Makefile"]
}
```

| Key | Meaning |
|---|---|
| `network` | Docker **bridge** network to join so the pod reaches services by name (`postgres:5432`). `"none"` cuts all networking. `host`, `container:…` and non-bridge drivers are refused. |
| `ports` | Container ports to publish on **free** `127.0.0.1` host ports, or `{"port": 3000, "fixed": true}` to keep the real port (see [Ports](#ports)). |
| `envFile` | `.env`-style file **inside the project** whose values can be used as `${VAR}` in `env`. |
| `env` | Extra environment for the pod. `${VAR}` comes from `envFile` only — never from your host environment. Unset variables are an error; `$$` is a literal `$`. |
| `resources` | `pids` (default 4096), `memory`, `cpus`. |
| `readOnly` | Project files and folders your host runs, which pods must not change (see [Project files that would run on your host](#project-files-that-would-run-on-your-host)). Paths relative to the project; no `..`, nothing under `node_modules` or `.git`. |
| `secrets` | Names of keychain secrets to hand to `shell` and `exec` pods, e.g. `["RESEND_API_KEY"]` (see [Secrets](#secrets)). Never `claude`, `agy` or `run` pods. |
| `shims` | `{"host": ["dev"]}`: package commands typed on the host go to a pod, except these scripts (see [Host shims](#host-shims)). |

**The config must be approved.** The file lives in the project, which pods can write — so airlock only uses a config whose exact content you've approved. `init` approves what it creates; after any edit (yours or a pod's), run `airlock trust` to review and approve it. Interactive launches ask; unattended ones (`run` from an agent, no terminal) refuse to start. Approvals live in `~/.config/airlock/trust/`, which no pod can reach.

## Ports

Each port in `ports` is published on a free host port chosen at launch, bound to `127.0.0.1` only:

```
● airlock airlock-my-app-3f9a1c
  port 3000 → http://127.0.0.1:52341
  port 3131 → http://127.0.0.1:52342
```

Inside the pod, `AIRLOCK_PORT_3000=52341` etc. tell your app its host-side URL. These ports never clash with a dev server on your host or with other pods. `shell`, `claude` and `exec` publish ports; `run` doesn't unless you pass `--ports`, and `shell --no-ports` and `exec --no-ports` publish none. `airlock ps` shows the mappings.

**Fixed ports.** A dev server often needs its real port, because OAuth callbacks, auth base URLs and cookies are set to it. Mark it fixed:

```json
{ "ports": [{ "port": 3000, "fixed": true }, 3131] }
```

- **`exec` and `shell`** publish it on `127.0.0.1:3000` itself, with `AIRLOCK_PORT_3000=3000`. It is never moved to another port. If 3000 is taken (something answers on `127.0.0.1` or `::1`, or holds it, including another pod), the pod refuses to start: `port 3000 is in use — is the dev server already running?`. Two pods started at the same instant can both pass that check; the second then fails in `docker run` with "ports are not available".
- **`claude`, `agy` and `run --ports`** publish it on a free host port, like any other entry. So an agent pod's own server never takes the real port, where it would receive OAuth redirects meant for your app and could register a service worker that outlives the pod. This does not keep agent-written code off that origin: the dev server serves whatever is in the project, including files an agent changed or added.

Use `airlock exec --no-ports pnpm test` (or `shell --no-ports`) for anything that serves nothing, so it can run beside `pnpm dev`.

> **Bind dev servers to `0.0.0.0` inside the pod**, not `localhost` (e.g. `"HOST": "0.0.0.0"` in `env`, `vite --host`, `next dev -H 0.0.0.0`). The host side stays `127.0.0.1`-only, so this doesn't expose anything to your LAN.

## Login

The in-pod `/login` browser flow doesn't work (the OAuth redirect is rejected), so pods use a **long-lived token**:

```sh
claude setup-token          # on the host; opens the browser, prints a token (needs a Claude subscription)
airlock auth claude         # paste it (hidden input), or: airlock auth claude < token.txt
```

This is a login for **your Claude subscription** (Pro/Max), the same plan you use on the host: usage counts against your plan's limits, and nothing is billed as API usage. It's an OAuth token (`sk-ant-oat…`), not an API key (`sk-ant-api…`).

Where it lives and who can see it:

- **The token file** is `~/.config/airlock/oauth-token` (mode 0600), in a folder that is never mounted into any pod. A pod can't read, change or replace that file.
- **The token itself** is handed to the pods that run Claude, `airlock claude` and `airlock run`, as the `CLAUDE_CODE_OAUTH_TOKEN` environment variable (through a private env-file, not the command line), because Claude inside the pod needs it to log in. So **anything running in those pods can read it** (`echo $CLAUDE_CODE_OAUTH_TOKEN`) and, with the network open, send it elsewhere — treat it like a password to your Claude plan. If you suspect a pod misbehaved, create a new one with `claude setup-token` and run `airlock auth claude`.
- **`airlock shell` and `airlock exec` get no token**, so a package running under `exec pnpm dev` can't read it directly. It can still write files that a later `claude` or `run` pod of the same project loads (its `node_modules`, the pod's `~/.claude`), and code planted there runs with the token. `claude` started by hand in a shell pod is not logged in; use `airlock claude` instead.

It doesn't refresh or rotate, so parallel pods can't log each other out — no shared credentials file, no refresh races.

**Google Antigravity (`agy`):**

```sh
airlock auth agy       # starts an isolated container (no project mounted); open URL, paste code
```

- Uses your Google AI Pro / Ultra subscription plan.
- Stored host-only in `~/.config/airlock/agy-oauth-token` (mode 0600).
- At launch, `airlock agy` and `airlock run --agent agy` get a private per-run read-only copy mounted at `/home/airlock/.gemini/antigravity-cli/antigravity-oauth-token` (with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`). Each project's `agy` sessions/settings live in `~/.airlock/agy-pods/<project>/`, mounted only into `agy` pods.
- `claude`, `shell` and `exec` pods never receive the Antigravity token or mount `~/.airlock/agy-pods/`, and `agy` pods never receive the Claude token or project keychain secrets.

## Secrets

A dev server needs API keys. Rather than a plaintext `.env` in the project, which every pod of the project can read, keep them in the macOS login keychain and name them in the config:

```sh
airlock secret set RESEND_API_KEY     # hidden input, or: airlock secret set X < file
airlock secret list                   # names only, never values (--all: every project's)
airlock secret rm RESEND_API_KEY
```

```json
{ "secrets": ["ANTHROPIC_API_KEY", "RESEND_API_KEY"] }
```

- Each is a generic password with service `airlock` and account `<project key>/<NAME>`. The project key is the name of the project's state dir, which comes from its path: a project can only fetch its own secrets, whatever its config says. Move or rename the project and you set them again (`secret list --all` shows the old ones). Values are printable ASCII, and go to `/usr/bin/security` on stdin, never on a command line.
- At launch, each listed name is read from the keychain and passed through the private env-file, like the login token. One that isn't stored, or can't be read (a locked keychain over SSH), is skipped with a warning, so the app runs as it would without the key.
- **Only `shell` and `exec` pods get them, never `claude`, `agy` or `run`.** It keeps `ANTHROPIC_API_KEY` and `GEMINI_API_KEY` away from agent pods, where they could switch agents from your subscription to API billing; so a secret may use those names, while `env` may not. `claude` or `agy` started by hand inside such a pod (`exec claude`, `exec agy`, or in a `shell`) does see them, and `exec` warns about it.

What this does **not** do:

- **It is not a wall between the agent and the keys.** An agent pod can change what an `exec` pod later runs: `package.json` scripts, source, `node_modules`, the project's package caches. Your next `airlock exec pnpm dev` then runs that code with the secrets loaded and the network open. List `package.json` and the lockfile under `readOnly`, and review the diff before an `exec` after an agent run. A diff doesn't show `node_modules` or the package caches: after an agent run you don't trust, delete `node_modules` and `~/.airlock/pods/<project>/pkg-cache/`, then reinstall from the lockfile.
- **It doesn't hide them from your host.** `security` itself created the items, so any process running as you can read one without a prompt (`security find-generic-password -s airlock -a … -w`), the host Claude session included. What it removes is the plaintext file inside the project, which every pod could read.
- A value changed to non-ASCII in Keychain Access comes back from `security` as hex and reaches the pod that way. Set values with `airlock secret set`.
- macOS only for now; elsewhere `secret` says so and pods start without them. `airlock doctor` shows each listed secret as stored or missing, once the config is trusted.

## Host shims

So nobody has to remember `airlock exec`, neither you in a terminal nor the host Claude session (which uses the same `PATH`):

```sh
airlock shims     # writes launchers to ~/.config/airlock/shims/ and prints:
export PATH="$HOME/.config/airlock/shims:$PATH"     # put this in ~/.zshrc or ~/.bashrc
```

The launchers cover `pnpm`, `npm`, `npx`, `node`, `tsx`, `yarn`, `bunx` and `bun`. airlock never edits your rc files. Each one looks upward for a `airlock.config.json`, from the current folder (for `node <file>`, from the file's folder):

- **No config, or one without `shims`:** the real command runs, as if the shims weren't there. Only projects that opt in are affected.
- **A config with `shims` that isn't trusted:** the command is refused with the `airlock trust` hint. It never runs on the host instead.
- **A project whose approved config had `shims`** stays opted in, because a pod can edit or delete that file. If `shims` disappears or a subfolder gains a config of its own, commands are refused until you approve the change with `airlock trust`, which warns that it turns the shims off (for the subfolder, everything under it). If the config is gone, they are refused, and so is `airlock init`, until you restore it; if you deleted it on purpose, `airlock shims --forget` (in a terminal, after a confirmation) opts the project out.
- **A trusted config with `shims`:** the command becomes `airlock exec --no-ports <cmd> <args…>`, with stdin, stdout, the exit code and Ctrl-C passed through, and without the banner. No ports, so `pnpm test` runs beside a running `pnpm dev`. No keychain secrets either: every `pnpm install` would hand them to postinstall scripts. An explicit `airlock exec` still gets them. The exceptions, which run on the host:
  - **A `shims.host` script:** `pnpm <script>`, `pnpm run <script>`, `npm run <script>`, `npm start`/`stop`/`test`, optionally followed by `-- <args>`. Airlock reads the script from the project's own `package.json` and runs it with `/bin/sh` in the project root, as npm would, but without the host's pnpm or npm (whose settings, like `script-shell` in `.npmrc`, a pod could write). It is refused unless `package.json` is under `readOnly`, and was for every pod of the project still running (one started under an older config can still write it). Arguments not after `--`, flags before the script, pnpm's own commands (`pnpm deploy`), a script `package.json` doesn't have, and a workspace package's own `package.json` all go to the pod instead. The script runs with the `PATH` you started it with, shims included, so a `pnpm test` inside it goes to a pod, minus relative entries like `node_modules/.bin`.
  - **`node <file>`, when no pod can write `<file>`:** it is outside the project (a global CLI, airlock itself), or under `readOnly` (for every running pod, as above) or a folder airlock always locks (e.g. `.claude/`, `.agents/`, `.gemini/`, `.git/hooks`), and no running pod found that path missing when it started (it may have created it). Every symlink on the way to it counts too: one a pod could have written sends the command to the pod, wherever it points. The host `node` gets the real path that was checked. `node` with no file, `node -e`, options before the file, and a file that doesn't exist as given go to the pod: the project's pod when an argument names something in it (`node ~/code/app/src`, from anywhere), else the current folder's.

```json
{ "shims": { "host": ["dev", "deploy:prod"] }, "readOnly": ["package.json", "scripts"] }
```

`shims.host` is for scripts that need the host's Docker, SSH or keychain. They should run no package code themselves; one that needs to (a dev script, say) calls `airlock exec` for that part. Put the files a host script runs under `readOnly` too. `airlock doctor` warns when `package.json` isn't, and when a real `pnpm`, `npm` or `node` comes before the shims on `PATH`.

The launchers start airlock with the absolute `node` it ran on when you wrote them, and skip relative `PATH` entries, and the shims folder under any spelling, when looking for the real commands. In an opted-in project, what runs on the host gets your `PATH` back, shims included, so a global tool's own `pnpm build` still goes to a pod. Run `airlock shims` again after moving airlock or that node; if airlock is gone, a launcher says so and runs the real command. Each shimmed command starts a fresh container: about half a second on a Mac with Docker Desktop. Where no config and no opted-in project is above the current folder, the launchers run the real command straight away, at no measurable cost, except `node`, which is routed by its file: about 0.08 s per call.

The shims stop accidents and narrow what a package can reach; they aren't a sandbox for the host. Still on the host:

- a command run by its full path (`/usr/local/bin/node`) or a tool the shims don't cover;
- a `shims.host` script and whatever it runs;
- a global CLI started by `node`, with whatever project files it loads (`eslint` reading `eslint.config.js`, say), and a `readOnly` script's imports from `node_modules`, which pods write;
- a command pointed at the project from outside it (`pnpm -C ~/code/app install` run from another folder), and what a command started outside an opted-in project runs in it (`npm run x` elsewhere, with `"x": "cd ../app && node src.js"`): the shims decide by the current folder, and outside opted-in projects they step aside entirely, for speed.

Approving a config that adds a `readOnly` path also approves that file's content as it is now, a pod's earlier edits included; `airlock trust` names the new paths so you can review them first. A pod already running when you approve it, started under a config that didn't list the path, can still change it until it exits. The shims refuse the path meanwhile. They also record its content when you approve, and if it has changed once that pod is gone, they keep refusing it until you review it and approve it with `airlock trust`. Shimmed pods get the config's `env` and `envFile` values, like any pod: keep real keys in `secrets`.

## Running several pods

Pods are independent: unique names (`airlock-<project>-<id>`), free ports, per-project state, and a token that doesn't rotate. `airlock ps` lists them; `airlock stop` stops the current project's pods (or `--all`, or by name). If a launcher is killed (even with `kill -9`), a small watchdog stops its pod within seconds and quarantines anything it planted. If the watchdog is killed too (e.g. a harness that kills the whole session), the pod keeps running until you `airlock stop` it.

Pods of the **same project** share its working tree and `.git`, so parallel agents committing in one repo can collide. Per-pod git worktrees are planned for v2.

## Updating or pinning Claude Code

```sh
airlock build                          # refetch the latest Claude Code
airlock build --claude-version 2.0.0   # pin (also: CLAUDE_CODE_VERSION=2.0.0)
```

The image is intentionally minimal: `node:24-slim` + `git` + `curl` + `less` + `jq` + `gh` + `pnpm` through corepack + Claude Code. A project's `packageManager` pin decides the pnpm version; without one, corepack fetches the latest pnpm on the project's first launch and keeps using it (it is cached in `pkg-cache/`). Add toolchains your projects need by editing the `Dockerfile` and re-running `airlock build`. `build` records the image ID; launches refuse a `airlock` tag that points at any other image.

## Security model

The pod is treated as hostile: assume the agent inside was prompt-injected. Two rules follow — the pod can't reach beyond the project, and **nothing the pod writes is trusted by the host later**.

### What a pod gets

One `docker run` (see `buildRunArgs` in [`src/docker.js`](../src/docker.js)):

- the project folder, read-write, at its real path — **except** the files below, which are read-only;
- its own project's state dir `~/.airlock/pods/<project>/` (sessions, Claude settings, package caches) — never another project's;
- the login token (`claude` and `run` only), keychain `secrets` (`shell` and `exec` only) and config env through a private env-file (not on the command line, not in the docker client's environment);
- your user's uid (`--user`), `--cap-drop=ALL`, `no-new-privileges`, `--pids-limit`, `--init`, optional memory/CPU caps;
- outbound network (or none), and only the ports you configured, on `127.0.0.1`.

### Project files that would run on your host

Some project files are executed or loaded by tools on your host later. A pod must not be able to plant them:

| Path | Why | Protection |
|---|---|---|
| `.git/hooks/` | run by git on commit/push | read-only (created if missing) |
| `.git/config` | `core.fsmonitor` runs on `git status`; hooksPath, filters, aliases | read-only |
| `.git/config.worktree` | overrides `.git/config` once `git sparse-checkout` turns `extensions.worktreeConfig` on | read-only if present; quarantined if created |
| the folder `core.hooksPath` names (e.g. `.githooks/`) | run by git on commit/push instead of `.git/hooks/` | read-only (created if missing); pod refuses to start if it is a symlink, outside the project, or the project itself. Every value counts: from `.git/config`, `.git/config.worktree`, your global and system git config and the files they include, and from the repo above when the project is a folder of a monorepo. A relative value in your global config (`core.hooksPath = .githooks`) applies to every repo, so that folder is created and locked in every project you launch. Only that folder is locked: a hook that calls other project files (husky's `.husky/_` stubs run `.husky/<hook>`) still runs whatever the pod wrote there |
| `.claude/` | settings, hooks, agents of the Claude session orchestrating from the host | read-only (created if missing) |
| `.agents/`, `.agent/`, `_agents/`, `_agent/` | skills, rules, and hooks (e.g. `.agents/hooks.json`) loaded by host Antigravity and other agents | read-only if present, quarantined if created |
| `.gemini/` | workspace config and customizations loaded by host Gemini / Antigravity | read-only if present, quarantined if created |
| `.mcp.json` | MCP servers started by host Claude | read-only if present, quarantined if a pod creates it |
| `.envrc` | run by direnv on `cd` | read-only if present, quarantined if created |
| `.vscode/`, `.idea/` | editor tasks and settings | read-only if present, quarantined if created |
| `.git` itself | could be swapped for a fresh repo with its own hooks | mounted as its own mount point, so it can't be moved or replaced |
| a file `.git/config` (or your global git config) includes (`[include]`, `[includeIf]`) | host git reads it like `.git/config` | pod refuses to start if it is inside the project, unless it is one of the read-only paths in this table or under one |
| `.git` as a file, when the project itself is a linked worktree or a submodule | says where git reads hooks and config | read-only; pod refuses to start if it points inside the project. The main repo's config is read for `core.hooksPath`. This covers the project's own `.git` file only, not the submodules inside it (see below) |
| `.git/commondir` | redirects where git reads config and hooks | pod refuses to start if present; quarantined if created |
| `.git` (in a non-git project) | a new repo with hooks | quarantined if created |
| paths in the config's `readOnly` (e.g. `scripts/`, `package.json`, `Makefile`) | scripts you run on the host | read-only if present, quarantined if created (a missing folder is quarantined whole); the folders above it are mount points, so they can't be swapped either; pod refuses to start if one is a symlink or is reached through one |

"Quarantined" means renamed to `<name>.airlock-quarantine-<timestamp>` after the run, with a warning. This also happens when the launcher is killed or crashes (the watchdog does it). If the watchdog can't run either (power loss, a harness that kills every process of the session), the next launch in that project does it before anything else — so until then the planted file is still there, and files you create yourself in that project in the meantime get quarantined too (renamed, never deleted). `airlock doctor` lists such interrupted runs. The same goes for a missing `readOnly` path that you create yourself during a run (a `git pull` that adds a `Makefile`, say): it is renamed at the end too.

**macOS: read-only files are locked while a pod runs.** On a case-insensitive file system a pod can write a read-only *file* through another spelling of its name (`.git/CONFIG`, `.MCP.json`); folders are not affected. So for the length of the run airlock also makes each such file (`.git/config`, `.mcp.json`, `.envrc`, a worktree's `.git` file, `readOnly` files) immutable (`chflags uchg`). No pod can write, rename, delete or hard-link it then, and neither can host tools, **including yours**: while any pod of the project runs, `git push -u`, `git remote add`, `git config`, `claude mcp add`, or saving a listed `package.json` in your editor fail with "Operation not permitted". The launch prints which files are locked. They are unlocked when the last running pod of the project exits, or by the watchdog if the launcher is killed. If both die (power loss), the next launch in that project unlocks them, or run `chflags nouchg <file>`. A file you made immutable yourself is left as it is.

As a second line, each of those files is also copied to `~/.config/airlock/` at launch. If it still changed, is gone, has a second hard link or a new mode after the run, the copy is put back and the changed one is kept as `<name>.airlock-quarantine-<timestamp>-<random>`, with a warning. On Linux the read-only mount is enough, and none of this happens.

A protected file with a second hard link stops the pod from starting: the other name is writable.

A file in `readOnly` is mounted as it was at launch. If a host tool replaces it by writing a new file and renaming it (many editors, `npm install` on `package.json`), a running pod keeps the old version until it restarts. A pod can't change a listed `package.json` at all, so `pnpm add` fails there; leave it out if pods should add dependencies. If any of these paths is a symlink, or resolves outside the project, the pod doesn't start: something planted it.

Git inside the pod still works for commits (identity comes from your global `user.name`/`user.email`), but `git config` writes to the repo fail — use `git -c key=value …` for one-off settings.

### What is still exposed

- **Everything else in the project**, read-write: source, `.env`, test configs, nested folders, root agent instruction files (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`), and `package.json` scripts, `Makefile` and the like unless you list them under `readOnly`. **Review the diff before running project scripts on your host** (`npm test`, `make`, …) — a hostile pod can put anything in them, or in the files they call, or alter instruction files for a later host agent session.
- **Git beyond the top-level hooks and config.** The pod can write the git index and create nested repositories in subfolders (which the index can register as submodules), and host git reads their settings too. The same goes for existing submodules and linked worktrees: their config and hooks under `.git/modules/` and `.git/worktrees/`, and each submodule's `.git` file, are pod-writable, and a host `git status` runs a submodule's `core.fsmonitor`. After an unattended run, inspect with hooks and fsmonitor off until you've reviewed the changes — see [After an unattended run](../INTEGRATION.md#after-an-unattended-run).
- **The network.** Outbound is open by default, so a pod can send the project (and the login token) anywhere. `"network": "none"` or `NET=none` cuts it, but also takes Claude offline.
- **The login token** — see [Login](#login).
- **Commands the shims don't catch:** a full path (`/usr/local/bin/node`), other tools, global CLIs (and the project files they load), and `shims.host` scripts run on the host. See [Host shims](#host-shims).
- **Keychain secrets** in `shell` and `exec` pods — see [Secrets](#secrets) for what they do and don't protect.
- **This project's pod history and caches** in `~/.airlock/pods/<project>/`: a pod can read and alter its own project's past sessions, Claude settings and package caches, so it can poison a package that the next pod of the project installs. The host never reads the caches, but it does run what lands in `node_modules` (`pnpm dev` on the host): the same trust as the rest of the working tree.
- **Hardlinks.** A hardlink inside the project to a file elsewhere on the same filesystem is reachable through the mount. It only matters for projects from untrusted sources.

### What you shouldn't allow an orchestrator

Auto-approve only `Bash(airlock run:*)` and the read-only `Bash(airlock guide:*)`. `airlock trust`, `auth`, `secret`, `exec`, `uninstall`, `stop` and plain `airlock` should stay behind a prompt (an `exec` pod gets the project's secrets): `trust` deliberately needs a terminal, and there's no `--yes`.

### Environment overrides

```sh
NET=none airlock            # no networking at all
MEMORY=4g CPUS=2 airlock    # cap memory/CPU for untrusted builds
PIDS=512 airlock            # lower the process cap
```

### Side effects outside the project folder

- `~/.config/airlock/` — host-only: login token, config approvals, built image ID, settings, the `shims/` launchers if you ran `airlock shims`, and short-lived private run files.
- On macOS, the keychain items you store with `airlock secret set` (service `airlock`). `uninstall` leaves them; remove them with `airlock secret rm`, or in Keychain Access for a project that moved (`secret list --all` shows them).
- `~/.airlock/pods/` — one Claude state dir per project (sessions, settings) and its `pkg-cache/` folder (corepack's pnpm downloads, the pnpm store and metadata cache, the npm cache). `~/.airlock/agy-pods/` — one Antigravity CLI state dir per project (mounted only into `agy` pods). `airlock uninstall` removes both, and deleting a project's `pkg-cache/` is always safe. A project's `env` can point any of `COREPACK_HOME`, `pnpm_config_store_dir`, `pnpm_config_cache_dir` and `npm_config_cache` elsewhere.
- The `airlock` Docker image (~1 GB with both Claude Code and Antigravity CLI, or ~700 MB with `--no-agy`), the `node:24-slim` base, and build cache.
- The global `airlock` command (a symlink created by `npm install -g`).
- In the project: an empty `.claude/` and `.git/hooks/` if they were missing, and any quarantined files. On macOS, while a pod runs, the immutable flag on its read-only files (see above).
- While running: one container per pod, one watchdog process, and published ports on `127.0.0.1`.

No `sudo`, no writes to your existing `~/.claude/`, shell rc files, or system paths.

**node_modules from before the pnpm cache.** pnpm records its store in `node_modules/.modules.yaml`. When the store moves (after upgrading airlock, or switching between a host and a pod `pnpm install`), the next `pnpm install` asks to remove `node_modules`, and without a terminal it waits forever. Delete `node_modules` (and a leftover `.pnpm-store` in the project) or run `airlock exec pnpm install --config.confirm-modules-purge=false` once. For a tree shared by host and pod, a `storeDir` in `pnpm-workspace.yaml` wins over airlock's setting, so both sides agree.

## Reference

### Platforms

- **macOS** with Docker Desktop, OrbStack or Colima — primary target.
- **Linux** with Docker Engine or Desktop.
- **Windows** via WSL2 only.

Running as root on the host makes Claude refuse `--dangerously-skip-permissions` (the pod runs as your user) — use a regular user.

### Coming from claude-pod

Airlock used to be called claude-pod. Stop any running pods, install the new command, then run this once:

```sh
airlock migrate   # state folders, keychain secrets, trusted projects' configs, shims
airlock build     # the image has a new name too
docker rmi claude-pod && npm uninstall -g claude-pod
```

`migrate` moves `~/.config/claude-pod` to `~/.config/airlock` and `~/.claude-pod` to `~/.airlock`, keeping anything already at the new place. It moves keychain secrets from service `claude-pod` to `airlock`, and renames `claude-pod.config.json` to `airlock.config.json` in every project you trusted and in the one you run it from. Those approvals still hold, because an approval is for the file's content, not its name. A config or `package.json` that mentions `claude-pod` or `CLAUDE_POD_*` is pointed out for you to edit (and re-`trust`). If you had shims, they are rewritten, and the new `PATH` line is printed. While your shell rc still names the old shims folder, launchers there keep commands going to pods until you change it.

### Uninstall

```sh
airlock uninstall        # image + ~/.airlock + ~/.config/airlock, after confirmation
npm uninstall -g airlock # the command itself
```

### Development

```sh
npm test    # node:test; uses a fake docker, no daemon needed
```

### License and trademarks

MIT — see [`LICENSE`](../LICENSE).

Claude Code is a separate product owned by Anthropic, PBC, and Google Antigravity CLI (`agy`) is a separate product owned by Google LLC; neither is redistributed by this project — `airlock build` fetches them at build time. This project is not affiliated with, endorsed by, or sponsored by Anthropic, PBC or Google LLC. "Claude", "Claude Code", "Google", "Gemini" and "Antigravity" are trademarks of their respective owners, referenced here nominatively.
