import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Root of this package (where the Dockerfile lives), resolved through the npm global symlink.
export const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const IMAGE = 'airlock';
export const CONFIG_FILE = 'airlock.config.json';

// Container label keys, used by `ps`/`stop` to find pods and by the image staleness check.
export const LABEL = 'airlock';
export const LABEL_PROJECT = 'airlock.project';
export const LABEL_MODE = 'airlock.mode';
export const LABEL_DOCKERFILE = 'airlock.dockerfile-sha256';

// Two state locations, split by who can write them:
//
//   ~/.config/airlock/   HOST-ONLY. Never mounted into any pod. Holds everything the launcher
//                           trusts: the login token, approved-config records, the built image ID,
//                           host settings, and short-lived private files (env-files, prompts).
//   ~/.airlock/pods/<p>/ POD-WRITABLE. One Claude config dir per project, mounted into that
//                           project's pods only. The launcher never trusts anything read from it.
//
// Both derive from os.homedir() only — no env-var overrides that a caller could use to redirect
// the launcher (tests set HOME).
export const hostDir = () => path.join(os.homedir(), '.config', 'airlock');
export const tokenPath = () => path.join(hostDir(), 'oauth-token');
export const agyTokenPath = () => path.join(hostDir(), 'agy-oauth-token');
export const trustDir = () => path.join(hostDir(), 'trust');
export const imageIdPath = () => path.join(hostDir(), 'image-id');
export const hostSettingsPath = () => path.join(hostDir(), 'settings.json');
export const runDir = () => path.join(hostDir(), 'run');
export const pendingDir = () => path.join(hostDir(), 'pending');

export const stateRoot = () => path.join(os.homedir(), '.airlock');
export const podsDir = () => path.join(stateRoot(), 'pods');
export const agyPodsDir = () => path.join(stateRoot(), 'agy-pods');

export const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

const projectSlug = (root) => {
  const slug = path.basename(root).toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^[-.]+/, '').slice(0, 30) || 'project';
  return `${slug}-${sha256(root).slice(0, 12)}`;
};

// Per-project pod state dir name: readable slug + hash of the real project path.
export const projectStateDir = (root) => path.join(podsDir(), projectSlug(root));

// Per-project Antigravity CLI state dir (sessions, settings), mounted only into `agy` pods.
export const agyProjectStateDir = (root) => path.join(agyPodsDir(), projectSlug(root));

// Where the per-project state dir is mounted inside the pod; also CLAUDE_CONFIG_DIR, so Claude
// keeps .claude.json there too and no single-file mount is needed.
export const POD_CONFIG_DIR = '/home/airlock/.claude';

// Where the per-project Antigravity state dirs and per-pod OAuth token copy are mounted in `agy`
// pods. `.gemini` and `.gemini/antigravity-cli` are separate sibling host dirs (both mount roots)
// so a pod can never swap `antigravity-cli` for a symlink on the host.
export const POD_GEMINI_DIR = '/home/airlock/.gemini';
export const POD_AGY_CLI_DIR = `${POD_GEMINI_DIR}/antigravity-cli`;
export const POD_AGY_TOKEN_PATH = `${POD_AGY_CLI_DIR}/antigravity-oauth-token`;

// Read-only mount path for `airlock run --agent agy` prompt files (keeps large prompts off argv).
export const POD_PROMPT_DIR = '/run/airlock/prompt';
export const POD_PROMPT_FILE = `${POD_PROMPT_DIR}/prompt.md`;

// Package-manager caches that outlive a pod, in the project's state dir (see cacheEnv in
// launch.js). Not `cache/`, which Claude Code itself uses inside its config dir.
export const POD_CACHE_DIR = `${POD_CONFIG_DIR}/pkg-cache`;
