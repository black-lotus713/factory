#!/usr/bin/env node
// Backstop for D38: was factory/install merged into the gate? (the owner, 2026-12-03, accepted item 7.)
//
//   node C:\factory\tools\check-gate.mjs <repo> [--gate gate] [--main main] [--remote origin] [--fetch] [--json]
//
// factory/install carries the repo's .claude launcher (category M) and only the owner merges it, into main. Nothing
// mechanical stops a session from merging it into the gate, so this check looks at the gate's history:
//   - install: commits reachable from the gate (local and <remote>/<gate>) that are reachable from factory/install
//     (local or <remote>/factory/install) but not from main (local or <remote>/<main>): factory/install, or part
//     of it, was merged into the gate.
//   - launcher: commits in the gate but not in main that touch .claude/skills/orchestrate/ (catches the same merge
//     after the factory/install branch is gone, or a hand-copied launcher). No session may write there (M).
// Exit 0: clean (or no gate yet). Exit 3: ALERT, tell the owner (only they settle it; nobody reverts on their own).
// Exit 1: error. Read-only: never changes a ref (--fetch only fetches).
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { codedError } from './lib/fsutil.mjs';

export const INSTALL_BRANCH = 'factory/install';
export const LAUNCHER_PATH = '.claude/skills/orchestrate';

function git(cwd, args, { allowFail = false } = {}) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw r.error;
  if (r.status !== 0 && !allowFail) throw codedError('GIT_FAILED', `git ${args.join(' ')} failed in ${cwd}: ${(r.stderr || r.stdout).trim()}`);
  return { code: r.status, out: (r.stdout || '').trim() };
}
const refExists = (cwd, ref) => git(cwd, ['rev-parse', '--verify', '-q', `${ref}^{commit}`], { allowFail: true }).code === 0;
const existing = (cwd, refs) => refs.filter((r) => refExists(cwd, r));
const lines = (s) => s.split('\n').map((l) => l.trim()).filter(Boolean);

/**
 * Check the gate. Returns { ok, skipped?, gate: [refs], main: [refs], install: [refs], installCommits: [{sha, subject}],
 * launcherCommits: [{sha, subject}] }. ok is false when either list is non-empty.
 */
export function checkGate(repo, { gate = 'gate', main = 'main', remote = 'origin', fetch = false } = {}) {
  const cwd = path.resolve(repo);
  if (git(cwd, ['rev-parse', '--git-dir'], { allowFail: true }).code !== 0) throw codedError('NOT_A_REPO', `${repo} is not a git repository`);
  if (fetch && git(cwd, ['remote', 'get-url', remote], { allowFail: true }).code === 0) git(cwd, ['fetch', '-q', remote]);
  const gateRefs = existing(cwd, [`refs/heads/${gate}`, `refs/remotes/${remote}/${gate}`]);
  const mainRefs = existing(cwd, [`refs/heads/${main}`, `refs/remotes/${remote}/${main}`]);
  const installRefs = existing(cwd, [`refs/heads/${INSTALL_BRANCH}`, `refs/remotes/${remote}/${INSTALL_BRANCH}`]);
  const base = { gate: gateRefs, main: mainRefs, install: installRefs, installCommits: [], launcherCommits: [] };
  if (!gateRefs.length) return { ok: true, skipped: `no branch ${gate} (local or ${remote}/${gate})`, ...base };
  const notMain = mainRefs.length ? ['--not', ...mainRefs] : [];
  const describe = (shas) => shas.map((sha) => ({ sha, subject: git(cwd, ['log', '-1', '--format=%s', sha]).out }));

  const inGate = new Set(lines(git(cwd, ['rev-list', ...gateRefs, ...notMain]).out));
  let installCommits = [];
  if (installRefs.length) {
    installCommits = lines(git(cwd, ['rev-list', ...installRefs, ...notMain]).out).filter((c) => inGate.has(c));
  }
  const launcherCommits = lines(git(cwd, ['rev-list', ...gateRefs, ...notMain, '--', LAUNCHER_PATH]).out);
  const r = { ...base, installCommits: describe(installCommits), launcherCommits: describe(launcherCommits) };
  return { ok: !installCommits.length && !launcherCommits.length, ...r };
}

/** The alert text for the owner (empty when ok). */
export function alertText(r, { gate = 'gate' } = {}) {
  if (r.ok) return '';
  const out = [`ALERT for the owner: the gate (${r.gate.join(', ')}) contains launcher changes that are not in main.`];
  if (r.installCommits.length) {
    out.push(`${INSTALL_BRANCH} (or part of it) was merged into ${gate}: ${r.installCommits.length} commit(s) reachable only from ${INSTALL_BRANCH}:`);
    for (const c of r.installCommits.slice(0, 20)) out.push(`  ${c.sha.slice(0, 10)} ${c.subject}`);
  }
  if (r.launcherCommits.length) {
    out.push(`${r.launcherCommits.length} commit(s) in ${gate} but not in main touch ${LAUNCHER_PATH}/:`);
    for (const c of r.launcherCommits.slice(0, 20)) out.push(`  ${c.sha.slice(0, 10)} ${c.subject}`);
  }
  out.push(`${INSTALL_BRANCH} is the repo's rules (category M): only the owner merges it, into main. No session reverts or`);
  out.push(`rewrites ${gate} on its own; hold further merges into ${gate} until the owner decides.`);
  return out.join('\n');
}

// ---------- CLI ----------

function main(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const nxt = argv[i + 1];
      if (nxt === undefined || nxt.startsWith('--')) flags[a.slice(2)] = true;
      else { flags[a.slice(2)] = nxt; i++; }
    } else pos.push(a);
  }
  const str = (k) => (typeof flags[k] === 'string' ? flags[k] : undefined);
  if (!pos[0]) {
    console.error('usage: check-gate.mjs <repo> [--gate gate] [--main main] [--remote origin] [--fetch] [--json]\n'
      + '  exit 0 clean, 3 ALERT (factory/install merged into the gate: tell the owner), 1 error');
    return argv.length ? 2 : 0;
  }
  const gate = str('gate') || 'gate';
  const r = checkGate(pos[0], { gate, main: str('main') || 'main', remote: str('remote') || 'origin', fetch: flags.fetch === true });
  if (flags.json === true) console.log(JSON.stringify(r, null, 2));
  else if (r.ok) console.log(r.skipped ? `ok: nothing to check (${r.skipped})` : `ok: ${gate} holds nothing from ${INSTALL_BRANCH} or ${LAUNCHER_PATH}/ beyond main`);
  else console.log(alertText(r, { gate }));
  return r.ok ? 0 : 3;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(`check-gate: ${err.code ? `${err.code}: ` : ''}${err.message}`);
    process.exitCode = 1;
  }
}
