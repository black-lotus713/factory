#!/usr/bin/env node
// Install the factory's thin launcher into a product repo (Patrick, 2026-12-03; D37).
//
//   node C:\factory\tools\install.mjs <repo> [--with-heartbeat] [--push] [--base main] [--remote origin] [--home H]
//
// Writes, in the repo's own git but never in its main checkout:
//   .claude/skills/orchestrate/SKILL.md   the person-invoked `orchestrate` skill (templates/orchestrate/SKILL.md),
//                                         which drives tools/start-effort.mjs from the factory. It records where
//                                         the factory is (FACTORY_DIR if set, else this script's factory folder);
//                                         FACTORY_DIR at run time overrides it. Nothing of the factory is vendored.
//   .claude/settings.json                 only with --with-heartbeat: the PostToolUse hook running
//                                         tools/heartbeat.mjs, merged in (existing keys and hooks are kept;
//                                         an existing factory heartbeat hook is updated in place, never doubled).
// These files are the repo's rules (category M). They are committed only on branch factory/install, in its own
// worktree <FACTORY_HOME>\efforts\<repo>\install\factory-wt (created from the base, default main, no upstream),
// through tools/factory-commit.mjs's install mode (allowlist: exactly those two paths; nothing in .factory/).
// --push pushes factory/install by explicit refspec. Patrick merges factory/install himself; the integrator never
// does. Idempotent: no change => nothing committed; a newer factory version updates the files and prints the diff.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { codedError } from './lib/fsutil.mjs';
import { ensureWorktree, commitInstall, INSTALL_BRANCH } from './factory-commit.mjs';
import { factoryDir, mainCheckout } from './start-effort.mjs';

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

/** The heartbeat hook command (forward slashes and quotes: works in Git Bash, cmd and PowerShell). */
export const heartbeatCommand = (factory = factoryDir()) => `node "${posix(path.join(factory, 'tools', 'heartbeat.mjs'))}"`;

/**
 * Merge the PostToolUse heartbeat hook into settings (an object, or the file's text). Every existing key and hook
 * is kept; a hook already running a factory heartbeat.mjs is pointed at this factory (never added twice).
 * Returns { settings, changed }.
 */
export function mergeHeartbeat(existing, { factory = factoryDir() } = {}) {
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
  if (out.hooks.PostToolUse === undefined) out.hooks.PostToolUse = [];
  if (!Array.isArray(out.hooks.PostToolUse)) throw codedError('BAD_SETTINGS', `${SETTINGS_PATH}: "hooks.PostToolUse" is not a list`);
  const command = heartbeatCommand(factory);
  let found = false;
  for (const group of out.hooks.PostToolUse) {
    for (const h of Array.isArray(group?.hooks) ? group.hooks : []) {
      if (h && typeof h.command === 'string' && HEARTBEAT_RE.test(h.command)) {
        found = true;
        if (h.command !== command) h.command = command;
      }
    }
  }
  if (!found) out.hooks.PostToolUse.push({ matcher: '*', hooks: [{ type: 'command', command }] });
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

/**
 * Install (or update) the launcher on factory/install. Returns
 * { repo, worktree, branch, written, committed, commit, files, diff, pushed }.
 */
export function install(repoArg, { withHeartbeat = false, push = false, base = 'main', remote = 'origin', home, factory = factoryDir() } = {}) {
  const repo = mainCheckout(repoArg);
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

// ---------- CLI ----------

const USAGE = `usage: install.mjs <repo> [--with-heartbeat] [--push] [--base main] [--remote origin] [--home H]
  Writes .claude/skills/orchestrate/SKILL.md (and, with --with-heartbeat, merges the heartbeat hook into
  .claude/settings.json) on branch factory/install in its own worktree, commits only those paths, and with
  --push pushes factory/install. The main checkout is untouched. Patrick merges factory/install himself.
  Factory location recorded in the skill: FACTORY_DIR if set, else ${factoryDir()}.`;

function main(argv) {
  const pos = argv.filter((a) => !a.startsWith('--'));
  const val = (k) => { const i = argv.indexOf(`--${k}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined; };
  const values = new Set(['base', 'remote', 'home'].map(val).filter(Boolean));
  const repo = pos.find((p) => !values.has(p));
  if (!repo) { console.error(USAGE); return argv.length ? 2 : 0; }
  const r = install(repo, {
    withHeartbeat: argv.includes('--with-heartbeat'), push: argv.includes('--push'),
    base: val('base') || 'main', remote: val('remote') || 'origin', home: val('home'),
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
  console.log(`Patrick merges ${r.branch} himself (the integrator never does); the skill then runs as /orchestrate <effort>.`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(`install: ${err.code ? `${err.code}: ` : ''}${err.message}`);
    process.exitCode = 1;
  }
}
