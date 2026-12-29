#!/usr/bin/env node
// Install the factory's thin launcher into a product repo (the owner, 2026-12-03; D37).
//
//   node C:\factory\tools\install.mjs <repo> [--with-heartbeat] [--push] [--base main] [--remote origin] [--home H]
//
// Writes, in the repo's own git but never in its main checkout:
//   .claude/skills/orchestrate/SKILL.md   the person-invoked `orchestrate` skill (templates/orchestrate/SKILL.md),
//                                         which drives tools/start-effort.mjs from the factory. It records where
//                                         the factory is (FACTORY_DIR if set, else this script's factory folder);
//                                         FACTORY_DIR at run time overrides it. Nothing of the factory is vendored.
//   .claude/settings.json                 only with --with-heartbeat: the heartbeat hooks, merged in: PostToolUse
//                                         runs tools/heartbeat.mjs, UserPromptSubmit runs it with --turn-start
//                                         (the turn-start marker). Both only write the heartbeat file; they never
//                                         message anyone (D48). Existing keys and hooks are kept; an existing
//                                         factory heartbeat hook is updated in place, never doubled.
//                                         Recommended instead (D70): the same hooks at USER level, which survive a
//                                         branch reset to the gate (no .claude/settings.json there):
//   node C:\factory\tools\install.mjs --user-heartbeat [--remove] [--settings F] [--home H]
//                                         merges them into ~/.claude/settings.json (backup first, idempotent, keeps
//                                         everything); their commands carry --user-level, and a repo-level hook for
//                                         the same FACTORY_HOME then writes nothing (no double writes).
// These files are the repo's rules (category M). They are committed only on branch factory/install, in its own
// worktree <FACTORY_HOME>\efforts\<repo>\install\factory-wt (created from the base, default main, no upstream),
// through tools/factory-commit.mjs's install mode (allowlist: exactly those two paths; nothing in .factory/).
// --push pushes factory/install by explicit refspec. The owner merges factory/install themselves; the integrator never
// does. Idempotent: no change => nothing committed; a newer factory version updates the files and prints the diff.
// Serialised (D46): the whole run holds the exclusive lease factory-install:<repo> (tools/leases.mjs, FACTORY_HOME),
// recorded with this process's pid; busy => LEASE_BUSY, nothing written. Released at the end, also on failure.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { atomicWrite, codedError } from './lib/fsutil.mjs';
import { ensureWorktree, commitInstall, INSTALL_BRANCH } from './factory-commit.mjs';
import { request as leaseRequest, release as leaseRelease, readLedger } from './leases.mjs';
import { factoryDir, mainCheckout } from './start-effort.mjs';
import { USER_LEVEL_FLAG, userSettingsPath } from './heartbeat.mjs';

export const SKILL_PATH = '.claude/skills/orchestrate/SKILL.md';
export const SETTINGS_PATH = '.claude/settings.json';
const HEARTBEAT_RE = /tools[\\/]+heartbeat\.mjs/i;

const posix = (p) => p.replace(/\\/g, '/');

export function factoryVersion(factory = factoryDir()) {
  try { return `factory version ${JSON.parse(readFileSync(path.join(factory, 'package.json'), 'utf8')).version}`; } catch { return 'factory version unknown'; }
}

/** The orchestrate skill's text for a factory location. */
export function renderSkill({ factory = factoryDir() } = {}) {
  const tpl = readFileSync(path.join(factory, 'templates', 'orchestrate', 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
  return tpl.split('{{factory_dir}}').join(posix(factory)).split('{{factory_version}}').join(factoryVersion(factory));
}

/**
 * The heartbeat hook command (forward slashes and quotes: works in Git Bash, cmd and PowerShell). With `home`, the
 * command carries --home (the dry run's FACTORY_HOME may not be the default, and a bg session's environment is not
 * its launcher's, D57); install.mjs itself passes none.
 */
export const heartbeatCommand = (factory = factoryDir(), home, { user = false } = {}) => `node "${posix(path.join(factory, 'tools', 'heartbeat.mjs'))}"${home ? ` --home "${posix(path.resolve(home))}"` : ''}${user ? ` ${USER_LEVEL_FLAG}` : ''}`;

/**
 * The hooks --with-heartbeat (repo level) or --user-heartbeat (user level, `user: true`: the commands carry
 * --user-level, and a repo-level hook for the same home stands down, D70) install: event -> command. Both only
 * write the heartbeat file (D48).
 */
export const heartbeatHooks = (factory = factoryDir(), home, { user = false } = {}) => ({
  PostToolUse: heartbeatCommand(factory, home, { user }),
  UserPromptSubmit: `${heartbeatCommand(factory, home, { user })} --turn-start`,
});

/**
 * Merge the heartbeat hooks (PostToolUse, and the UserPromptSubmit turn-start marker) into settings (an object, or
 * the file's text). Every existing key and hook is kept; per event, a hook already running a factory heartbeat.mjs
 * is pointed at this factory's command for that event (never added twice). Idempotent. Returns { settings, changed }.
 * `home` (optional) adds --home to the commands (the dry run's sample repo, D63).
 */
export function mergeHeartbeat(existing, { factory = factoryDir(), home, user = false } = {}) {
  let settings = existing ?? {};
  if (typeof settings === 'string') {
    try { settings = settings.trim() ? JSON.parse(settings) : {}; } catch (err) {
      throw codedError('BAD_SETTINGS', `${SETTINGS_PATH} is not valid JSON (${err.message}): fix it by hand; nothing written`);
    }
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw codedError('BAD_SETTINGS', `${SETTINGS_PATH} is not a JSON object`);
  const out = structuredClone(settings);
  if (out.hooks === undefined) out.hooks = {};
  if (!out.hooks || typeof out.hooks !== 'object' || Array.isArray(out.hooks)) throw codedError('BAD_SETTINGS', `${SETTINGS_PATH}: "hooks" is not an object`);
  const wanted = Object.entries(heartbeatHooks(factory, home, { user }));
  for (const [event] of wanted) {
    if (out.hooks[event] !== undefined && !Array.isArray(out.hooks[event])) throw codedError('BAD_SETTINGS', `${SETTINGS_PATH}: "hooks.${event}" is not a list`);
  }
  for (const [event, command] of wanted) {
    if (out.hooks[event] === undefined) out.hooks[event] = [];
    let found = false;
    for (const group of out.hooks[event]) {
      for (const h of Array.isArray(group?.hooks) ? group.hooks : []) {
        if (h && typeof h.command === 'string' && HEARTBEAT_RE.test(h.command)) {
          found = true;
          if (h.command !== command) h.command = command;
        }
      }
    }
    // UserPromptSubmit takes no matcher; PostToolUse matches every tool.
    if (!found) out.hooks[event].push(event === 'PostToolUse' ? { matcher: '*', hooks: [{ type: 'command', command }] } : { hooks: [{ type: 'command', command }] });
  }
  return { settings: out, changed: JSON.stringify(out) !== JSON.stringify(settings) };
}

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (r.error) throw r.error;
  if (r.status !== 0) throw codedError('GIT_FAILED', `git ${args.join(' ')} failed in ${cwd}: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout;
}

/** Write `text` to wt/rel only if it differs (CRLF-insensitive). Returns true if written. */
function writeIfChanged(wt, rel, text) {
  const file = path.join(wt, ...rel.split('/'));
  if (existsSync(file) && readFileSync(file, 'utf8').replace(/\r\n/g, '\n') === text.replace(/\r\n/g, '\n')) return false;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text, 'utf8');
  return true;
}

/** The install lease's resource name for a repo (basename of its main checkout). */
export const installResource = (repo) => `factory-install:${path.basename(repo)}`;

/**
 * Install (or update) the launcher on factory/install, holding factory-install:<repo> for the whole run. Returns
 * { repo, worktree, branch, written, committed, commit, files, diff, pushed, lease }.
 */
export async function install(repoArg, opts = {}) {
  const repo = mainCheckout(repoArg);
  const resource = installResource(repo);
  const holder = (opts.holder || process.env.FACTORY_SESSION || '').trim() || `install-${process.pid}`;
  const r = await leaseRequest(opts.home, {
    resource, kind: 'exclusive', holder: { session: holder, effort: 'install', repo: path.basename(repo), pid: process.pid },
  });
  if (r.status !== 'granted') {
    await leaseRelease(opts.home, { resource, session: holder });
    const res = (await readLedger(opts.home)).resources[resource];
    const by = (res?.holders || []).map((h) => `${h.session}${h.pid ? ` (pid ${h.pid})` : ''}`).join(', ') || 'another run';
    throw codedError('LEASE_BUSY', `${resource} is held by ${by}: another install of this repo is running; nothing written. Try again after it ends`);
  }
  try {
    return { ...installLocked(repo, opts), lease: { resource, holder } };
  } finally {
    await leaseRelease(opts.home, { resource, session: holder });
  }
}

function installLocked(repo, { withHeartbeat = false, push = false, base = 'main', remote = 'origin', home, factory = factoryDir() } = {}) {
  const wt = ensureWorktree(repo, { name: 'install', base, remote, home });
  if (wt.branch !== INSTALL_BRANCH) throw codedError('NOT_INSTALL_BRANCH', `unexpected branch ${wt.branch}`);
  const written = [];
  if (writeIfChanged(wt.worktree, SKILL_PATH, renderSkill({ factory }))) written.push(SKILL_PATH);
  if (withHeartbeat) {
    const file = path.join(wt.worktree, ...SETTINGS_PATH.split('/'));
    const { settings, changed } = mergeHeartbeat(existsSync(file) ? readFileSync(file, 'utf8') : null, { factory });
    if (changed && writeIfChanged(wt.worktree, SETTINGS_PATH, `${JSON.stringify(settings, null, 2)}\n`)) written.push(SETTINGS_PATH);
  }
  const before = git(wt.worktree, ['rev-parse', 'HEAD']).trim();
  const c = commitInstall(wt.worktree, {
    message: `factory: install the orchestrate launcher (${factoryVersion(factory)})${withHeartbeat ? ' with the heartbeat hook' : ''}`,
    push, remote,
  });
  const diff = c.committed ? git(wt.worktree, ['diff', '--no-color', `${before}..HEAD`, '--']) : '';
  return { repo, worktree: wt.worktree, branch: wt.branch, written, committed: c.committed, commit: c.commit, files: c.files, diff, pushed: c.pushed };
}

// ---------- user-level heartbeat hooks (D70) ----------

/** Drop every factory heartbeat hook from settings (an object); empty groups go, other hooks and keys stay. */
export function removeHeartbeat(settings) {
  const out = structuredClone(settings ?? {});
  let changed = false;
  for (const event of Object.keys(out.hooks && typeof out.hooks === 'object' ? out.hooks : {})) {
    if (!Array.isArray(out.hooks[event])) continue;
    const groups = [];
    for (const g of out.hooks[event]) {
      if (!Array.isArray(g?.hooks)) { groups.push(g); continue; }
      const kept = g.hooks.filter((h) => !(h && typeof h.command === 'string' && HEARTBEAT_RE.test(h.command)));
      if (kept.length !== g.hooks.length) changed = true;
      if (kept.length) groups.push({ ...g, hooks: kept });
    }
    out.hooks[event] = groups;
  }
  return { settings: out, changed };
}

/**
 * Merge the heartbeat hooks into the USER-level settings file (D70; default userSettingsPath(): FACTORY_USER_SETTINGS,
 * CLAUDE_CONFIG_DIR\settings.json, else ~/.claude/settings.json), so every session gets them whatever its branch
 * carries. Every existing key and hook is kept; idempotent (no change => nothing written). Before the first change
 * the file is copied to <file>.factory-backup (kept once: never overwritten). Invalid JSON => BAD_SETTINGS, nothing
 * written. `remove: true` takes the factory heartbeat hooks out again. Returns { file, changed, backup, commands }.
 */
export function installUserHeartbeat({ file = userSettingsPath(), factory = factoryDir(), home, remove = false } = {}) {
  const target = path.resolve(file);
  const text = existsSync(target) ? readFileSync(target, 'utf8').replace(/^﻿/, '') : null;
  let result;
  try {
    if (remove) {
      let cur = {};
      try { cur = text && text.trim() ? JSON.parse(text) : {}; } catch (err) { throw codedError('BAD_SETTINGS', `not valid JSON (${err.message})`); }
      result = removeHeartbeat(cur);
    } else {
      result = mergeHeartbeat(text, { factory, home, user: true });
    }
  } catch (err) {
    throw codedError(err.code || 'BAD_SETTINGS', `${target}: ${err.message.replace(`${SETTINGS_PATH} `, '').replace(`${SETTINGS_PATH}: `, '')}; nothing written`);
  }
  const commands = heartbeatHooks(factory, home, { user: true });
  if (!result.changed) return { file: target, changed: false, backup: null, commands };
  let backup = null;
  if (text !== null) {
    backup = `${target}.factory-backup`;
    if (!existsSync(backup)) copyFileSync(target, backup);
  }
  atomicWrite(target, `${JSON.stringify(result.settings, null, 2)}\n`);
  return { file: target, changed: true, backup, commands };
}

// ---------- the guard hook (D80) ----------

const GUARD_CMD_RE = /tools[\\/]+guard\.mjs/i;
/** Merge the guard (PreToolUse, every tool) into the user-level settings. Same care as the heartbeat hooks. */
export function installUserGuard({ file = userSettingsPath(), factory = factoryDir(), home } = {}) {
  const target = path.resolve(file);
  const text = existsSync(target) ? readFileSync(target, 'utf8').replace(/^\uFEFF/, '') : null;
  let s;
  try { s = text && text.trim() ? JSON.parse(text) : {}; } catch (err) { throw codedError('BAD_SETTINGS', `${target}: not valid JSON (${err.message}); nothing written`); }
  if (!s || typeof s !== 'object' || Array.isArray(s) || (s.hooks !== undefined && (typeof s.hooks !== 'object' || Array.isArray(s.hooks))) || (s.hooks?.PreToolUse !== undefined && !Array.isArray(s.hooks.PreToolUse))) throw codedError('BAD_SETTINGS', `${target}: unexpected shape; nothing written`);
  const command = `node "${posix(path.join(factory, 'tools', 'guard.mjs'))}"${home ? ` --home "${posix(path.resolve(home))}"` : ''}`;
  const before = JSON.stringify(s);
  s.hooks ??= {};
  const others = (s.hooks.PreToolUse || []).map((g) => (Array.isArray(g?.hooks) ? { ...g, hooks: g.hooks.filter((h) => !GUARD_CMD_RE.test(h?.command || '')) } : g)).filter((g) => !Array.isArray(g?.hooks) || g.hooks.length);
  s.hooks.PreToolUse = [...others, { matcher: '*', hooks: [{ type: 'command', command }] }];
  if (JSON.stringify(s) === before) return { file: target, changed: false, command };
  if (text !== null && !existsSync(`${target}.factory-backup`)) copyFileSync(target, `${target}.factory-backup`);
  atomicWrite(target, `${JSON.stringify(s, null, 2)}\n`);
  return { file: target, changed: true, command };
}

// ---------- CLI ----------

// A function, not a constant: start-effort.mjs imports this module (and it imports start-effort), so nothing here
// may call factoryDir() while the modules load.
const usage = () => `usage: install.mjs <repo> [--with-heartbeat] [--push] [--base main] [--remote origin] [--home H] [--holder S]
  Writes .claude/skills/orchestrate/SKILL.md (and, with --with-heartbeat, merges the heartbeat hooks, PostToolUse
  and the UserPromptSubmit turn-start marker, into .claude/settings.json) on branch factory/install in its own worktree, commits only those paths, and with
  --push pushes factory/install. The main checkout is untouched. The owner merges factory/install themselves.
  Factory location recorded in the skill: FACTORY_DIR if set, else ${factoryDir()}.
  Holds the exclusive lease factory-install:<repo> for the run (holder --holder, FACTORY_SESSION, else install-<pid>).
usage: install.mjs --user-guard [--settings F] [--home H]
  Required before launching item sessions: the guard hook, at user level (tools/guard.mjs).
usage: install.mjs --user-heartbeat [--remove] [--settings F] [--home H]
  Recommended (D70): merges the heartbeat hooks into the USER-level settings (default FACTORY_USER_SETTINGS, else
  CLAUDE_CONFIG_DIR\\settings.json, else ~/.claude/settings.json), keeping every existing key and hook; the file is
  backed up to <file>.factory-backup before the factory's first change. Idempotent. A repo-level hook for the same
  FACTORY_HOME then stands down, so nothing is written twice. --remove takes them out again.`;

async function main(argv) {
  const pos = argv.filter((a) => !a.startsWith('--'));
  const val = (k) => { const i = argv.indexOf(`--${k}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined; };
  if (argv.includes('--user-guard')) {
    const r = installUserGuard({ file: val('settings') || userSettingsPath(), home: val('home') });
    console.log(r.changed ? `installed the guard in ${r.file}` : `no change: ${r.file} already has it`);
    console.log(`  PreToolUse: ${r.command}`);
    console.log('It holds only sessions the factory launched; your own sessions are never touched.');
    return 0;
  }
  if (argv.includes('--user-heartbeat')) {
    const r = installUserHeartbeat({ file: val('settings') || userSettingsPath(), home: val('home'), remove: argv.includes('--remove') });
    const verb = argv.includes('--remove') ? 'removed the factory heartbeat hooks from' : 'merged the heartbeat hooks into';
    if (!r.changed) console.log(`no change: ${r.file} is already up to date`);
    else console.log(`${verb} ${r.file}${r.backup ? ` (backup of the file before the factory's first change: ${r.backup})` : ' (it did not exist: created)'}`);
    if (!argv.includes('--remove')) {
      console.log(`  PostToolUse:      ${r.commands.PostToolUse}`);
      console.log(`  UserPromptSubmit: ${r.commands.UserPromptSubmit}`);
      console.log('They run for every Claude Code session on this machine and write only for sessions in the heartbeat registry.');
      console.log('Sessions already running pick them up when they are next started or resumed.');
    }
    return 0;
  }
  const values = new Set(['base', 'remote', 'home', 'holder'].map(val).filter(Boolean));
  const repo = pos.find((p) => !values.has(p));
  if (!repo) { console.error(usage()); return argv.length ? 2 : 0; }
  const r = await install(repo, {
    withHeartbeat: argv.includes('--with-heartbeat'), push: argv.includes('--push'),
    base: val('base') || 'main', remote: val('remote') || 'origin', home: val('home'), holder: val('holder'),
  });
  console.log(`repo:      ${r.repo} (main checkout untouched)`);
  console.log(`worktree:  ${r.worktree} (${r.branch})`);
  if (!r.committed) console.log('no change: nothing committed (already up to date)');
  else {
    console.log(`committed: ${r.commit} (${r.files.join(', ')})`);
    console.log('');
    console.log(r.diff.trimEnd());
  }
  if (r.pushed) console.log(`pushed:    ${r.pushed.refspec} to ${r.pushed.remote}`);
  else if (argv.includes('--push')) console.log('push:      remote already up to date');
  console.log('');
  console.log(`the owner merges ${r.branch} themselves (the integrator never does); the skill then runs as /orchestrate <effort>.`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => {
    console.error(`install: ${err.code ? `${err.code}: ` : ''}${err.message}`);
    process.exitCode = 1;
  });
}
