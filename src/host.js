// Host-only state (~/.config/airlock): never mounted into a pod, so a pod can't read or forge it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agyTokenPath, hostDir, hostSettingsPath, tokenPath } from './paths.js';
import { ensurePrivateDir, readRegularFile, writeFileAtomic } from './safefs.js';
import { CliError } from './ui.js';

export const AGENTS = ['claude', 'agy'];

// ── Login tokens ──────────────────────────────────────────────────────────────────────────────
// Claude: a long-lived token from `claude setup-token`, handed to Claude pods as
// CLAUDE_CODE_OAUTH_TOKEN. Never rotates, so parallel pods share nothing writable.
// Antigravity (`agy`): the OAuth token file written by `agy`'s file-based token storage during
// `airlock auth agy`, kept host-only and copied per-run into `agy` pods only (mounted read-only).

export function readToken() {
  try {
    return readRegularFile(tokenPath(), 16 * 1024)?.toString('utf8').trim() || null;
  } catch {
    return null;
  }
}

export function validateToken(token) {
  const t = token.trim();
  if (!t) throw new CliError('No token given.');
  if (!/^[\x21-\x7e]{20,4096}$/.test(t)) throw new CliError('That does not look like a token (expected one line of printable characters).');
  return t;
}

export function saveToken(token) {
  ensurePrivateDir(hostDir());
  writeFileAtomic(tokenPath(), `${token}\n`);
}

const MAX_AGY_TOKEN = 64 * 1024;

export function readAgyToken() {
  try {
    const bytes = readRegularFile(agyTokenPath(), MAX_AGY_TOKEN);
    return bytes && bytes.length ? bytes : null;
  } catch {
    return null;
  }
}

export function validateAgyToken(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  if (!buf.toString('utf8').trim()) throw new CliError('No Antigravity login token given.');
  if (buf.length > MAX_AGY_TOKEN) throw new CliError(`Antigravity login token is too large (${buf.length} bytes).`);
  return buf;
}

export function saveAgyToken(data) {
  ensurePrivateDir(hostDir());
  writeFileAtomic(agyTokenPath(), validateAgyToken(data));
}

// ── Host settings ─────────────────────────────────────────────────────────────────────────────
// ~/.config/airlock/settings.json, e.g. {"runDirs": ["/Users/me/scratch"], "defaultAgent": "claude"}

function hostSettings() {
  try {
    const s = JSON.parse(readRegularFile(hostSettingsPath())?.toString('utf8') || '{}');
    return s && typeof s === 'object' ? s : {};
  } catch (e) {
    throw new CliError(`Could not read ${hostSettingsPath()}: ${e.message}`);
  }
}

export function defaultAgent() {
  const a = hostSettings().defaultAgent;
  if (a === undefined) return 'claude';
  if (typeof a !== 'string' || !AGENTS.includes(a)) {
    throw new CliError(`${hostSettingsPath()}: "defaultAgent" must be one of ${AGENTS.join(', ')}.`);
  }
  return a;
}

function realOrNull(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

// Where `airlock run` may read --prompt-file and write --out: the system temp dirs (agent
// scratchpads live there) plus any `runDirs` you list. Stops an orchestrating agent that is
// auto-approved for `airlock run` from using it to ship arbitrary host files (~/.ssh/…) into a
// pod, or to write output files anywhere.
export function allowedRunDirs() {
  const dirs = [os.tmpdir(), '/tmp', '/var/tmp'];
  const extra = hostSettings().runDirs;
  if (extra !== undefined) {
    if (!Array.isArray(extra) || extra.some((d) => typeof d !== 'string' || !path.isAbsolute(d))) {
      throw new CliError(`${hostSettingsPath()}: "runDirs" must be an array of absolute paths.`);
    }
    dirs.push(...extra);
  }
  return [...new Set(dirs.map(realOrNull).filter(Boolean))];
}
