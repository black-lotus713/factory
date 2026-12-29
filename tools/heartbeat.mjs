#!/usr/bin/env node
// Heartbeat hook. Registered (tools/install.mjs --with-heartbeat) as a PostToolUse hook and as a
// UserPromptSubmit hook with --turn-start (marks the start of a turn). Reads the hook JSON on stdin and writes
// <status dir>/<session name>.heartbeat.json = { updated, last_tool, turn_started }
// atomically. It records what the session last did; liveness comes from `claude agents --json`.
// Fixed rule (D48): a heartbeat never sends a message and never touches the status snapshot. Parents read
// heartbeat files only in restart and lease reconcile, never as a trigger.
//
// Which session (D57): a `claude --bg` session gets no FACTORY_* environment from its launcher, so the hook resolves
// itself from its hook input against a registry the launchers write, <FACTORY_HOME>\machine\heartbeat-sessions.json
// (`heartbeat.mjs register`, run by start-effort, the dry run and every parent right after a launch):
//   1. session_id: the entry whose recorded id (the short id `claude --bg` prints, a prefix of the real id) the
//      hook's session_id starts with;
//   2. else cwd: the entry whose recorded cwd (a session's own worktree, <repo>\.claude\worktrees\<name>) is the
//      hook's cwd or contains it (longest wins). The orchestrator runs in the main checkout, which the owner's own
//      sessions share, so it is registered without a cwd: only its id identifies it;
//   3. else FACTORY_SESSION + FACTORY_STATUS_DIR from the environment (manual runs; no launcher sets them);
//   4. else nothing is written.
// FACTORY_HOME comes from --home, the environment, else C:\factory-home.
// It must never fail the tool call: every hook path exits 0 and writes nothing it can't resolve.
//
// Where the hook is installed (D70): a session whose branch is reset to the gate loses the repo-level hook (the
// gate has no .claude/settings.json), so the recommended place is USER level, ~/.claude/settings.json
// (`install.mjs --user-heartbeat`), whose commands carry --user-level. It then runs for every Claude Code session
// on the machine, the owner's own included; a session that isn't in the registry resolves to nothing and gets no
// write (step 4 above; the environment step only if FACTORY_SESSION and FACTORY_STATUS_DIR are both set). No
// double writes: a repo-level invocation (no --user-level) writes nothing when the user-level settings carry a
// --user-level heartbeat hook for the same event and the same FACTORY_HOME (that one writes instead).
// User settings file: FACTORY_USER_SETTINGS, else CLAUDE_CONFIG_DIR\settings.json, else ~/.claude/settings.json.
import path from 'node:path';
import os from 'node:os';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { atomicWriteJson, readJson } from './lib/fsutil.mjs';
import { withLock } from './lib/lock.mjs';

export const DEFAULT_HOME = 'C:\\factory-home';
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ID_RE = /^[0-9a-f][0-9a-f-]{5,}$/i;
const MAX_ENTRIES = 500;

const homeOf = (home) => path.resolve(home || process.env.FACTORY_HOME || DEFAULT_HOME);
export const registryPath = (home) => path.join(homeOf(home), 'machine', 'heartbeat-sessions.json');
const normPath = (p) => path.resolve(String(p)).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

function readStdin(timeoutMs = 2000) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) { resolve(''); return; }
    let data = '';
    const done = () => { clearTimeout(t); resolve(data); };
    const t = setTimeout(done, timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => { data += d; });
    process.stdin.on('end', done);
    process.stdin.on('error', done);
  });
}

export function heartbeat({ statusDir, name, input = {}, now = new Date(), turnStart = false }) {
  if (!statusDir || !name || !NAME_RE.test(name)) return null;
  const file = path.join(statusDir, `${name}.heartbeat.json`);
  let prev = null;
  try { prev = readJson(file, null); } catch { prev = null; }
  const at = now.toISOString();
  const event = input.hook_event_name;
  const newTurn = turnStart || event === 'UserPromptSubmit' || event === 'SessionStart';
  const hb = {
    updated: at,
    last_tool: newTurn ? (prev?.last_tool ?? null) : (typeof input.tool_name === 'string' ? input.tool_name : null),
    turn_started: newTurn || !prev?.turn_started ? at : prev.turn_started,
  };
  atomicWriteJson(file, hb);
  return hb;
}

// ---------- where the hook is installed (D70) ----------

export const USER_LEVEL_FLAG = '--user-level';
export const HEARTBEAT_CMD_RE = /tools[\\/]+heartbeat\.mjs/i;

/** The user-level Claude Code settings file: FACTORY_USER_SETTINGS, CLAUDE_CONFIG_DIR\settings.json, ~/.claude/settings.json. */
export function userSettingsPath(env = process.env) {
  if (env.FACTORY_USER_SETTINGS) return path.resolve(env.FACTORY_USER_SETTINGS);
  if (env.CLAUDE_CONFIG_DIR) return path.join(path.resolve(env.CLAUDE_CONFIG_DIR), 'settings.json');
  return path.join(os.homedir(), '.claude', 'settings.json');
}

function readSettings(file) {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
    return v && typeof v === 'object' ? v : null;
  } catch { return null; }
}

/** The heartbeat hook commands a settings object carries for an event (PostToolUse by default). */
export function heartbeatCommandsIn(settings, event = 'PostToolUse') {
  const groups = settings?.hooks?.[event];
  if (!Array.isArray(groups)) return [];
  const out = [];
  for (const g of groups) {
    for (const h of Array.isArray(g?.hooks) ? g.hooks : []) {
      if (h && typeof h.command === 'string' && HEARTBEAT_CMD_RE.test(h.command)) out.push(h.command);
    }
  }
  return out;
}

/** The FACTORY_HOME a hook command will use (its --home, else the environment's, else the default), normalised. */
export function commandHome(command) {
  const m = String(command).match(/--home\s+(?:"([^"]+)"|(\S+))/);
  return normPath(homeOf(m ? (m[1] ?? m[2]) : undefined));
}

/**
 * Should this (repo-level) hook invocation stand down? True when the user-level settings carry a --user-level
 * heartbeat hook for the same event and the same FACTORY_HOME: that one writes the heartbeat (D70).
 */
export function userLevelCovers({ event = 'PostToolUse', home, userSettings = userSettingsPath() } = {}) {
  const s = readSettings(userSettings);
  if (!s) return false;
  const want = normPath(homeOf(home));
  return heartbeatCommandsIn(s, event).some((c) => c.includes(USER_LEVEL_FLAG) && commandHome(c) === want);
}

/**
 * Where a session would get its heartbeat hook from: { user, worktree } (worktree null without a cwd). Checks
 * PostToolUse in the user-level settings and in <cwd>\.claude\settings.json and settings.local.json.
 */
export function hookCoverage({ cwd, userSettings = userSettingsPath() } = {}) {
  const user = heartbeatCommandsIn(readSettings(userSettings)).length > 0;
  let worktree = null;
  if (cwd) {
    worktree = ['settings.json', 'settings.local.json']
      .some((f) => heartbeatCommandsIn(readSettings(path.join(path.resolve(String(cwd)), '.claude', f))).length > 0);
  }
  return { user, worktree };
}

/** The register-time warning when no heartbeat hook would run for the session (D70), else null. */
export function coverageWarning({ cwd, userSettings = userSettingsPath() } = {}) {
  const c = hookCoverage({ cwd, userSettings });
  if (c.user || c.worktree) return null;
  const fix = `install it once at user level: node ${path.join(path.dirname(fileURLToPath(import.meta.url)), 'install.mjs')} --user-heartbeat`;
  return cwd
    ? `no heartbeat hook in ${userSettings} nor in ${path.join(path.resolve(String(cwd)), '.claude', 'settings.json')}: this session writes no heartbeat (${fix})`
    : `no heartbeat hook in ${userSettings}; without --cwd this session relies on its checkout's .claude/settings.json, which register can't see (${fix})`;
}

// ---------- registry (D57) ----------

export function readRegistry(home) {
  let r = null;
  try { r = readJson(registryPath(home), null); } catch { r = null; }
  return r && Array.isArray(r.entries) ? r : { version: 1, entries: [] };
}

// An unexpanded shell variable or loop placeholder ($1, ${name}) left in a path (D63).
const UNEXPANDED_RE = /\$[0-9{]/;

/**
 * Check a --cwd before it is recorded (D63): one with an unexpanded `$<digit>` / `${` or a folder that doesn't
 * exist throws BAD_CWD. Returns a warning (string) when its last path segment isn't the session name (a session's
 * worktree is <repo>\.claude\worktrees\<name>), else null.
 */
export function checkCwd(name, cwd) {
  const s = String(cwd);
  if (UNEXPANDED_RE.test(s)) {
    throw Object.assign(new Error(`--cwd ${JSON.stringify(s)} contains an unexpanded "$" (a loop or substitution variable?): register each session with its own literal command; nothing written`), { code: 'BAD_CWD' });
  }
  let isDir = false;
  try { isDir = statSync(s).isDirectory(); } catch { isDir = false; }
  if (!isDir) throw Object.assign(new Error(`--cwd ${JSON.stringify(s)} is not an existing folder (register after the launch has created the worktree); nothing written`), { code: 'BAD_CWD' });
  const last = path.basename(path.resolve(s));
  return last.toLowerCase() === String(name).toLowerCase()
    ? null
    : `--cwd ${path.resolve(s)} does not end in the session name ${name} (expected <repo>\\.claude\\worktrees\\${name}); recorded anyway, check it`;
}

/**
 * Record (or update) a launched session: { name, statusDir, cwd?, id? }. One entry per (status dir, name); a later
 * call keeps fields it doesn't give (register the id and the cwd after the launch, which creates the worktree).
 * A cwd that checkCwd refuses throws BAD_CWD and writes nothing; its warning, if any, goes to `onWarning`.
 */
export async function register({ home, name, statusDir, cwd, id, now = new Date(), onWarning, userSettings = userSettingsPath() } = {}) {
  if (!name || !NAME_RE.test(name)) throw Object.assign(new Error(`invalid session name ${JSON.stringify(name)}`), { code: 'BAD_NAME' });
  if (!statusDir) throw Object.assign(new Error('status dir is required'), { code: 'BAD_ARGS' });
  if (id != null && !ID_RE.test(String(id))) throw Object.assign(new Error(`invalid session id ${JSON.stringify(id)}`), { code: 'BAD_ID' });
  if (UNEXPANDED_RE.test(String(statusDir))) throw Object.assign(new Error(`--status-dir ${JSON.stringify(statusDir)} contains an unexpanded "$"; nothing written`), { code: 'BAD_ARGS' });
  if (cwd) {
    const warning = checkCwd(name, cwd);
    if (warning && onWarning) onWarning(warning);
  }
  const file = registryPath(home);
  mkdirSync(path.dirname(file), { recursive: true });
  return withLock(`${file}.lock`, async () => {
    const reg = readRegistry(home);
    const key = `${normPath(statusDir)}|${name}`;
    const i = reg.entries.findIndex((e) => `${normPath(e.status_dir)}|${e.name}` === key);
    const prev = i >= 0 ? reg.entries.splice(i, 1)[0] : {};
    const entry = {
      name,
      status_dir: path.resolve(statusDir),
      cwd: cwd ? path.resolve(cwd) : (prev.cwd ?? null),
      id: id ? String(id).toLowerCase() : (prev.id ?? null),
      registered_at: now.toISOString(),
    };
    reg.entries.push(entry);
    if (reg.entries.length > MAX_ENTRIES) reg.entries.splice(0, reg.entries.length - MAX_ENTRIES);
    atomicWriteJson(file, reg);
    return entry;
  }).then((entry) => {
    // D70: say so when no heartbeat hook would run for this session (it is registered anyway).
    const w = coverageWarning({ cwd: entry.cwd, userSettings });
    if (w && onWarning) onWarning(w);
    return entry;
  });
}

/** { name, statusDir, by } for this hook input, or null (see the header for the order). */
export function resolveSession(input = {}, { home, env = process.env } = {}) {
  const entries = readRegistry(home).entries.filter((e) => e && NAME_RE.test(e.name || '') && e.status_dir);
  const newest = (list) => list.sort((a, b) => String(b.registered_at).localeCompare(String(a.registered_at)))[0];
  const sid = typeof input.session_id === 'string' ? input.session_id.toLowerCase() : '';
  if (sid) {
    const byId = entries.filter((e) => e.id && sid.startsWith(e.id));
    if (byId.length) {
      const best = Math.max(...byId.map((e) => e.id.length));
      const e = newest(byId.filter((x) => x.id.length === best));
      return { name: e.name, statusDir: e.status_dir, by: 'session_id' };
    }
  }
  if (typeof input.cwd === 'string' && input.cwd) {
    const here = normPath(input.cwd);
    const byCwd = entries.filter((e) => e.cwd && (here === normPath(e.cwd) || here.startsWith(`${normPath(e.cwd)}/`)));
    if (byCwd.length) {
      const best = Math.max(...byCwd.map((e) => normPath(e.cwd).length));
      const e = newest(byCwd.filter((x) => normPath(x.cwd).length === best));
      return { name: e.name, statusDir: e.status_dir, by: 'cwd' };
    }
  }
  if (env.FACTORY_SESSION && env.FACTORY_STATUS_DIR) return { name: env.FACTORY_SESSION, statusDir: env.FACTORY_STATUS_DIR, by: 'env' };
  return null;
}

// ---------- CLI ----------

function flagValue(argv, name) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < argv.length && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined;
}

const USAGE = `usage:
  heartbeat.mjs [--turn-start] [--home H]      the hook (stdin: hook JSON); writes <status dir>\\<name>.heartbeat.json
  heartbeat.mjs register --name N --status-dir D [--cwd <session worktree>] [--id <printed id>] [--home H]
      record a launched session so its hook finds it: run right after \`claude --bg\` with the printed id, and
      --cwd <repo>\\.claude\\worktrees\\<name> for a session launched with --worktree (never for the main checkout).
      Refused (exit 1, nothing written): a --cwd that doesn't exist or holds an unexpanded $1 / \${...}; warned:
      a --cwd whose last folder isn't <name>; and when neither the user-level settings (FACTORY_USER_SETTINGS,
      CLAUDE_CONFIG_DIR, else ~/.claude/settings.json) nor <cwd>\\.claude\\settings.json carries the heartbeat hook
      (install it at user level: install.mjs --user-heartbeat). One literal command per session, no loops.
  heartbeat.mjs resolve [--home H]             print which session a hook input (stdin) resolves to`;

async function hookMain(argv) {
  try {
    const raw = await readStdin();
    let input = {};
    try { input = raw.trim() ? JSON.parse(raw) : {}; } catch { input = {}; }
    const home = flagValue(argv, 'home');
    const turnStart = argv.includes('--turn-start');
    if (!argv.includes(USER_LEVEL_FLAG)) {
      // A repo-level hook stands down when the user-level one covers this event and home (D70: no double writes).
      const event = turnStart || input.hook_event_name === 'UserPromptSubmit' ? 'UserPromptSubmit' : 'PostToolUse';
      if (userLevelCovers({ event, home })) return process.exit(0);
    }
    const who = resolveSession(input, { home });
    if (who) heartbeat({ statusDir: who.statusDir, name: who.name, input, turnStart });
  } catch {
    // never fail the tool call
  }
  process.exit(0);
}

async function main(argv) {
  const cmd = argv[0];
  if (cmd === 'register') {
    try {
      const e = await register({
        home: flagValue(argv, 'home'), name: flagValue(argv, 'name'), statusDir: flagValue(argv, 'status-dir'),
        cwd: flagValue(argv, 'cwd'), id: flagValue(argv, 'id'),
        onWarning: (w) => console.error(`heartbeat: WARNING: ${w}`),
      });
      console.log(JSON.stringify(e, null, 2));
      return 0;
    } catch (err) {
      console.error(`heartbeat: ${err.code ? `${err.code}: ` : ''}${err.message}`);
      return 1;
    }
  }
  if (cmd === 'resolve') {
    const raw = await readStdin();
    let input = {};
    try { input = raw.trim() ? JSON.parse(raw) : {}; } catch { input = {}; }
    console.log(JSON.stringify(resolveSession(input, { home: flagValue(argv, 'home') })));
    return 0;
  }
  if (cmd === 'help' || cmd === '--help') { console.error(USAGE); return 0; }
  return hookMain(argv);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, () => { process.exitCode = 0; });
}
