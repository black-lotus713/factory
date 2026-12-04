#!/usr/bin/env node
// The ONLY committer of factory files (a working repo's `.factory\`). See docs/design.md 5.7.
//
// Factory changes never go to main: they are committed on a dedicated branch `factory/<name>` (an effort's
// name, or `adopt` for adoption), in that branch's own worktree:
//   <FACTORY_HOME>\efforts\<repo>\<name>\factory-wt
// The main checkout is never touched (only git's worktree metadata changes). The branch reaches the gate
// through the integrator (category D) and main only through Patrick's main merge (K).
//
// commit refuses (non-zero, nothing committed) when:
//   - the worktree's branch is not `factory/*` (or HEAD is detached);
//   - the branch is main, master, or the remote's default branch;
//   - anything is already staged outside `.factory/`;
//   - after staging with the explicit pathspec `-- .factory`, anything staged is outside `.factory/`.
// Push (only with --push) uses the explicit refspec refs/heads/factory/<name>:refs/heads/factory/<name>,
// never a bare `git push`, never --force, and refuses a target that is main, master or the default branch.
import path from 'node:path';
import { existsSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { codedError } from './lib/fsutil.mjs';

export const BRANCH_PREFIX = 'factory/';
export const FACTORY_PATH = '.factory';
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PROTECTED = ['main', 'master'];

export const factoryHome = (home) => home || process.env.FACTORY_HOME || 'C:\\factory-home';

/** The factory branch for an effort (or `adopt`). */
export function factoryBranch(name) {
  if (typeof name !== 'string' || !NAME_RE.test(name) || name.endsWith('.lock') || name.includes('..')) {
    throw codedError('BAD_NAME', `invalid factory branch name ${JSON.stringify(name)} (letters, digits, . _ -)`);
  }
  return `${BRANCH_PREFIX}${name}`;
}

/** Where the factory worktree of <repo> for <name> lives: <FACTORY_HOME>\efforts\<repo name>\<name>\factory-wt. */
export function factoryWorktreePath(repoDir, name, { home } = {}) {
  factoryBranch(name);
  return path.join(factoryHome(home), 'efforts', path.basename(path.resolve(repoDir)), name, 'factory-wt');
}

function git(cwd, args, { allowFail = false } = {}) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (r.error) throw codedError('GIT_FAILED', `git ${args.join(' ')}: ${r.error.message}`);
  const res = { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
  if (res.code !== 0 && !allowFail) {
    throw codedError('GIT_FAILED', `git ${args.join(' ')} failed (exit ${res.code}) in ${cwd}: ${res.err || res.out}`);
  }
  return res;
}

const refExists = (cwd, ref) => git(cwd, ['rev-parse', '--verify', '-q', `${ref}^{commit}`], { allowFail: true }).code === 0;
const samePath = (a, b) => path.resolve(a).replace(/[\\/]+$/, '').toLowerCase() === path.resolve(b).replace(/[\\/]+$/, '').toLowerCase();
const inFactory = (p) => p === FACTORY_PATH || p.startsWith(`${FACTORY_PATH}/`);
const zlist = (s) => s.split('\0').filter(Boolean);

/** Branch names that may never receive a factory commit or push: main, master and the remote's default branch. */
export function protectedBranches(cwd, remote = 'origin') {
  const out = new Set(PROTECTED);
  const local = git(cwd, ['symbolic-ref', '-q', '--short', `refs/remotes/${remote}/HEAD`], { allowFail: true });
  if (local.code === 0 && local.out.startsWith(`${remote}/`)) out.add(local.out.slice(remote.length + 1));
  else if (git(cwd, ['remote', 'get-url', remote], { allowFail: true }).code === 0) {
    const ls = git(cwd, ['ls-remote', '--symref', remote, 'HEAD'], { allowFail: true });
    const m = ls.code === 0 && /^ref:\s*refs\/heads\/(\S+)\s+HEAD/m.exec(ls.out);
    if (m) out.add(m[1]);
  }
  return out;
}

/**
 * Make sure branch factory/<name> and its worktree exist. Branch source, first that exists: the local
 * branch, <remote>/factory/<name>, then the base (local <base>, else <remote>/<base>; default: gate).
 * Returns { worktree, branch, created }.
 */
export function ensureWorktree(repoDir, { name, base = 'gate', remote = 'origin', home, worktree } = {}) {
  repoDir = path.resolve(repoDir);
  const branch = factoryBranch(name);
  const wt = path.resolve(worktree || factoryWorktreePath(repoDir, name, { home }));
  if (git(repoDir, ['rev-parse', '--git-dir'], { allowFail: true }).code !== 0) {
    throw codedError('NOT_A_REPO', `${repoDir} is not a git repository`);
  }
  if (existsSync(wt)) {
    const top = git(wt, ['rev-parse', '--show-toplevel'], { allowFail: true });
    if (top.code !== 0 || !samePath(top.out, wt)) throw codedError('NOT_A_WORKTREE', `${wt} exists but is not a git worktree`);
    const cur = git(wt, ['symbolic-ref', '-q', '--short', 'HEAD'], { allowFail: true }).out;
    if (cur !== branch) throw codedError('WRONG_BRANCH', `${wt} is on ${cur || 'a detached HEAD'}, not ${branch}`);
    return { worktree: wt, branch, created: false };
  }
  git(repoDir, ['worktree', 'prune']);
  if (refExists(repoDir, `refs/heads/${branch}`)) {
    git(repoDir, ['worktree', 'add', wt, branch]);
  } else {
    const from = refExists(repoDir, `refs/remotes/${remote}/${branch}`) ? `refs/remotes/${remote}/${branch}`
      : refExists(repoDir, `refs/heads/${base}`) ? `refs/heads/${base}`
        : refExists(repoDir, `refs/remotes/${remote}/${base}`) ? `refs/remotes/${remote}/${base}` : null;
    if (!from) throw codedError('NO_BASE', `no branch ${base} (local or ${remote}/${base}) to start ${branch} from; pass --base`);
    // --no-track: the factory branch never gets an upstream such as gate or main.
    git(repoDir, ['worktree', 'add', '--no-track', '-b', branch, wt, from]);
  }
  return { worktree: wt, branch, created: true };
}

/** Refuse unless wt is a worktree root on a factory/* branch that is not protected. Returns the branch. */
export function assertFactoryBranch(wt, { remote = 'origin' } = {}) {
  const top = git(wt, ['rev-parse', '--show-toplevel'], { allowFail: true });
  if (top.code !== 0 || !samePath(top.out, wt)) throw codedError('NOT_A_WORKTREE', `${wt} is not the root of a git worktree`);
  const branch = git(wt, ['symbolic-ref', '-q', '--short', 'HEAD'], { allowFail: true }).out;
  if (!branch) throw codedError('NOT_FACTORY_BRANCH', `${wt} has a detached HEAD; factory files are committed only on ${BRANCH_PREFIX}<name>`);
  if (!branch.startsWith(BRANCH_PREFIX) || branch.length === BRANCH_PREFIX.length) {
    throw codedError('NOT_FACTORY_BRANCH', `${wt} is on ${branch}; factory files are committed only on ${BRANCH_PREFIX}<name>`);
  }
  if (protectedBranches(wt, remote).has(branch)) throw codedError('PROTECTED_BRANCH', `${branch} is main or the default branch: refused`);
  return branch;
}

/**
 * Commit `.factory/` in a factory worktree; optionally push the branch with an explicit refspec.
 * Returns { branch, worktree, committed, commit, files, pushed }.
 */
export function commitFactory(wt, { message, push = false, remote = 'origin' } = {}) {
  wt = path.resolve(wt);
  const branch = assertFactoryBranch(wt, { remote });
  const staged = () => zlist(git(wt, ['diff', '--cached', '--name-only', '-z']).out);
  const before = staged().filter((p) => !inFactory(p));
  if (before.length) throw codedError('OTHER_STAGED', `staged changes outside ${FACTORY_PATH}/ in ${wt}: ${before.join(', ')}; nothing committed`);
  if (existsSync(path.join(wt, FACTORY_PATH)) && !statSync(path.join(wt, FACTORY_PATH)).isDirectory()) {
    throw codedError('BAD_FACTORY_DIR', `${FACTORY_PATH} in ${wt} is not a directory`);
  }

  git(wt, ['add', '-A', '--', FACTORY_PATH]);
  const files = staged();
  const outside = files.filter((p) => !inFactory(p));
  if (outside.length) {
    git(wt, ['reset', '-q', '--', FACTORY_PATH]);
    throw codedError('OUTSIDE_FACTORY', `would commit paths outside ${FACTORY_PATH}/: ${outside.join(', ')}; nothing committed`);
  }
  let commit = null;
  if (files.length) {
    const msg = message || `factory: update ${FACTORY_PATH} on ${branch}`;
    // Pathspec on commit too (--only semantics): nothing outside .factory can ride along.
    git(wt, ['commit', '-q', '-m', msg, '--', FACTORY_PATH]);
    const changed = zlist(git(wt, ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', '--root', 'HEAD']).out);
    const bad = changed.filter((p) => !inFactory(p));
    if (bad.length) {
      git(wt, ['reset', '-q', '--soft', 'HEAD~1']);
      throw codedError('OUTSIDE_FACTORY', `commit touched paths outside ${FACTORY_PATH}/ (${bad.join(', ')}); undone`);
    }
    commit = git(wt, ['rev-parse', 'HEAD']).out;
  }
  const pushed = push ? pushFactory(wt, { remote }) : null;
  return { branch, worktree: wt, committed: !!commit, commit, files, pushed };
}

/** Push the worktree's factory branch to the same name on the remote. Explicit refspec, no force. */
export function pushFactory(wt, { remote = 'origin' } = {}) {
  wt = path.resolve(wt);
  const branch = assertFactoryBranch(wt, { remote });
  if (remote.startsWith('-')) throw codedError('BAD_REMOTE', `bad remote ${JSON.stringify(remote)}`);
  const refspec = `refs/heads/${branch}:refs/heads/${branch}`;
  const target = refspec.split(':')[1].slice('refs/heads/'.length);
  if (protectedBranches(wt, remote).has(target)) throw codedError('PROTECTED_BRANCH', `refusing to push to ${target}`);
  git(wt, ['push', remote, refspec]);
  return { remote, refspec };
}

// ---------- CLI ----------

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-m') { flags.message = argv[++i]; continue; }
    if (a.startsWith('--')) {
      const nxt = argv[i + 1];
      if (nxt === undefined || nxt.startsWith('--')) flags[a.slice(2)] = true;
      else { flags[a.slice(2)] = nxt; i++; }
    } else pos.push(a);
  }
  return { pos, flags };
}

const USAGE = `usage:
  factory-commit.mjs path <repo> --name N [--home H]
        print the factory worktree path for factory/N (<FACTORY_HOME>\\efforts\\<repo>\\N\\factory-wt)
  factory-commit.mjs ensure <repo> --name N [--base gate] [--remote origin] [--home H]
        create branch factory/N (from the base, default gate) and its worktree if missing; print the path
  factory-commit.mjs commit <repo> --name N [-m "message"] [--push] [--base gate] [--remote origin] [--home H]
        stage .factory only (git add -A -- .factory) in that worktree and commit it on factory/N;
        --push pushes refs/heads/factory/N to the same name on the remote, never main
  The <repo> is the main checkout (only git's worktree list changes there). Names: an effort, or "adopt".`;

function main(argv) {
  const [cmd, ...rest] = argv;
  const { pos, flags } = parseArgs(rest);
  const str = (k) => (typeof flags[k] === 'string' ? flags[k] : undefined);
  if (!['path', 'ensure', 'commit'].includes(cmd) || !pos[0] || !str('name')) { console.error(USAGE); return cmd ? 2 : 0; }
  const opts = { name: str('name'), base: str('base') || 'gate', remote: str('remote') || 'origin', home: str('home') };
  if (cmd === 'path') { console.log(factoryWorktreePath(pos[0], opts.name, opts)); return 0; }
  const e = ensureWorktree(pos[0], opts);
  if (cmd === 'ensure') {
    console.log(JSON.stringify(e, null, 2));
    return 0;
  }
  const r = commitFactory(e.worktree, { message: str('message'), push: flags.push === true, remote: opts.remote });
  console.log(JSON.stringify(r, null, 2));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(`factory-commit: ${err.code ? `${err.code}: ` : ''}${err.message}`);
    process.exitCode = 1;
  }
}
