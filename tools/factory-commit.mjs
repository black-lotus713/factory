#!/usr/bin/env node
// The ONLY committer of factory files (a working repo's `.factory\`). See docs/design.md 5.7.
//
// Factory changes never go to main: they are committed on a dedicated branch `factory/<name>` (an effort's
// name, or `adopt` for adoption), in that branch's own worktree:
//   <FACTORY_HOME>\efforts\<repo>\<name>\factory-wt
// The main checkout is never touched (only git's worktree metadata changes). The branch reaches the gate
// through the integrator (category D) and main only through the owner's main merge (K).
//
// commit refuses (non-zero, nothing committed) when:
//   - the worktree's branch is not `factory/*` (or HEAD is detached);
//   - the branch is main, master, or the remote's default branch;
//   - anything is already staged outside `.factory/`;
//   - after staging with the explicit pathspec `-- .factory`, anything staged is outside `.factory/`;
//   - the holder doesn't hold factory-config:<repo>, or the branch lacks the gate's `.factory/` changes;
//   - on factory/<effort>, the effort's newest authority version isn't approved or doesn't state
//     factory_commit: ["orchestrator"] (an unapproved file grants nothing, D53).
// Push (only with --push) uses the explicit refspec refs/heads/factory/<name>:refs/heads/factory/<name>,
// never a bare `git push`, never --force, and refuses a target that is main, master or the default branch.
//
// Concurrent efforts on one repo (D34): every write of a profile version or decisions line in a factory worktree,
// and every commit here, needs the exclusive machine-wide lease `factory-config:<repo>` (tools/leases.mjs ledger
// in FACTORY_HOME). `lock` takes it and brings factory/<name> up to date with the gate's `.factory/` (fast-forward,
// or rebase of commits not yet pushed); a rebase conflict aborts and holds for the owner (never resolved here).
// `commit --push` releases it after the push; `unlock` releases it when nothing was written.
//
// Authority (D35): a commit on factory/<effort> needs the effort's authority file (<effort dir>, the worktree's
// parent) to state `factory_commit: ["orchestrator"]`, and that newest version must be approved (approved_by/approved_at,
// D41/D53): an unapproved authority file grants nothing, this right included. factory/adopt (the owner's tuning step)
// has no effort authority.
//
// Install mode (D37): the launcher that tools/install.mjs writes into a repo's `.claude/` is the repo's rules (M),
// not `.factory`. It is committed only on `factory/install`, in its own worktree, by `commit-install`, whose path
// allowlist is exactly `.claude/skills/orchestrate/**` and `.claude/settings.json` (nothing in `.factory/`). Every
// other guard is the same (factory/* only, never main or the default branch, explicit refspec push, no upstream).
// A dirty path outside the allowlist anywhere in that worktree refuses the commit. `commit` (the .factory mode)
// refuses factory/install, and the integrator never merges it: The owner does.
import path from 'node:path';
import { existsSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { codedError, appendLine, DEFAULT_HOME } from './lib/fsutil.mjs';
import { request as leaseRequest, release as leaseRelease, readLedger } from './leases.mjs';
import { loadAuthority, hasFactoryCommitRight } from './profile.mjs';

export const BRANCH_PREFIX = 'factory/';
export const FACTORY_PATH = '.factory';
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PROTECTED = ['main', 'master'];
/** The branch of the installed launcher (tools/install.mjs); merged only by the owner. */
export const INSTALL_BRANCH = 'factory/install';
/** Install mode's allowlist: exactly these paths (a directory entry ends in '/', and covers everything below it). */
export const INSTALL_PATHS = Object.freeze(['.claude/skills/orchestrate/', '.claude/settings.json']);
export const inInstall = (p) => INSTALL_PATHS.some((a) => (a.endsWith('/') ? p.startsWith(a) : p === a));

export const factoryHome = (home) => home || process.env.FACTORY_HOME || DEFAULT_HOME;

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

// ---------- the factory-config lease (D34) ----------

/** The exclusive machine-wide lease serialising `.factory` writes of one repo. */
export const configResource = (repoName) => `factory-config:${repoName}`;

/** The repo name of a checkout or worktree: basename of the main checkout (git common dir's parent). */
export function repoNameOf(wt) {
  const common = git(wt, ['rev-parse', '--path-format=absolute', '--git-common-dir']).out;
  return path.basename(common).toLowerCase() === '.git' ? path.basename(path.dirname(common)) : path.basename(common).replace(/\.git$/i, '');
}

const hasRemote = (cwd, remote) => git(cwd, ['remote', 'get-url', remote], { allowFail: true }).code === 0;
const isAncestor = (cwd, a, b) => git(cwd, ['merge-base', '--is-ancestor', a, b], { allowFail: true }).code === 0;
/** Commits reachable from `ref` but from none of `not`, touching .factory (at most one listed). */
const factoryCommits = (cwd, ref, not) => git(cwd, ['rev-list', '--max-count=1', ref, '--not', ...not, '--', FACTORY_PATH]).out;

/** The gate ref to compare against: <remote>/<base> if known, else local <base>. */
function gateRef(cwd, { base = 'gate', remote = 'origin' } = {}) {
  if (refExists(cwd, `refs/remotes/${remote}/${base}`)) return `refs/remotes/${remote}/${base}`;
  if (refExists(cwd, `refs/heads/${base}`)) return `refs/heads/${base}`;
  throw codedError('NO_BASE', `no branch ${base} (local or ${remote}/${base}) to bring the factory branch up to date with`);
}

/** Where the mechanics are logged: <FACTORY_HOME>\machine\factory-config.log.jsonl (leases.log.jsonl has the lease itself). */
export const configLogPath = (home) => path.join(factoryHome(home), 'machine', 'factory-config.log.jsonl');
function logConfig(home, entry) {
  try { appendLine(configLogPath(home), { at: new Date().toISOString(), ...entry }); } catch { /* the log never blocks */ }
}

/**
 * Is the factory branch missing any of the gate's `.factory/` changes, or is another factory branch carrying
 * `.factory/` commits that are in neither the gate nor this branch? Returns { gate, missing, pending }.
 */
export function factoryState(wt, { base = 'gate', remote = 'origin' } = {}) {
  const branch = assertFactoryBranch(wt, { remote });
  const gate = gateRef(wt, { base, remote });
  const missing = !!factoryCommits(wt, gate, ['HEAD']);
  const own = new Set([`refs/heads/${branch}`, `refs/remotes/${remote}/${branch}`]);
  const refs = zlist(git(wt, ['for-each-ref', '--format=%(refname)%00', 'refs/heads/factory/', `refs/remotes/${remote}/factory/`]).out)
    .map((r) => r.trim()).filter((r) => r && !own.has(r) && r !== gate);
  const pending = refs.filter((r) => !!factoryCommits(wt, r, [gate, 'HEAD']));
  return { branch, gate, missing, pending };
}

/**
 * Bring factory/<name> (checked out in wt) up to date with the gate's `.factory/`: nothing to do, a fast-forward,
 * or a rebase of commits not pushed yet. Refuses (nothing changed) when another factory branch is not merged into
 * the gate yet, when pushed commits would have to be rewritten, or the worktree is dirty. A rebase conflict is
 * aborted: REBASE_CONFLICT, hold for the owner. Returns { action: 'none'|'fast-forward'|'rebase', gate }.
 */
export function syncWithGate(wt, { base = 'gate', remote = 'origin' } = {}) {
  wt = path.resolve(wt);
  if (hasRemote(wt, remote)) git(wt, ['fetch', '-q', remote]);
  const { branch, gate, missing, pending } = factoryState(wt, { base, remote });
  if (pending.length) {
    // Fail closed (D45): name the blocking branch(es) so the orchestrator can tell the owner which one.
    const branches = [...new Set(pending.map((r) => r.replace('refs/heads/', '').replace(`refs/remotes/${remote}/`, '')))];
    throw codedError('PENDING_FACTORY_MERGE', `blocked by unmerged factory branch${branches.length > 1 ? 'es' : ''} ${branches.join(', ')}: `
      + `${branches.length > 1 ? 'they carry' : 'it carries'} .factory changes not yet in ${base} (refs: ${pending.join(', ')}). Nothing written. `
      + `The integrator merges ${branches.join(', ')} into ${base} first (or the owner settles it); then lock again`, { pending, branches });
  }
  if (!missing) return { action: 'none', gate };
  if (git(wt, ['status', '--porcelain']).out) {
    throw codedError('DIRTY_WORKTREE', `${wt} has uncommitted changes and ${branch} lacks .factory changes from ${base}: refused`);
  }
  if (isAncestor(wt, 'HEAD', gate)) {
    git(wt, ['merge', '-q', '--ff-only', gate]);
    return { action: 'fast-forward', gate };
  }
  const pushed = `refs/remotes/${remote}/${branch}`;
  if (refExists(wt, pushed) && !isAncestor(wt, pushed, gate)) {
    throw codedError('NEEDS_GATE_MERGE', `${branch} has pushed commits not in ${base}; rebasing would rewrite them (no force push). `
      + `The integrator merges ${branch} into ${base} first; then lock again`);
  }
  const r = git(wt, ['rebase', '-q', gate], { allowFail: true });
  if (r.code !== 0) {
    git(wt, ['rebase', '--abort'], { allowFail: true });
    throw codedError('REBASE_CONFLICT', `rebasing ${branch} onto ${base} conflicts inside ${FACTORY_PATH}/; aborted, nothing changed. `
      + `Never resolved by a session (M): hold for the owner. ${r.err || r.out}`.trim());
  }
  return { action: 'rebase', gate };
}

/** factory/install never carries .factory: no lease, no growth or adopt write, no .factory commit there. */
function assertNotInstall(branch) {
  if (branch === INSTALL_BRANCH) throw codedError('RESERVED_BRANCH', `${INSTALL_BRANCH} carries the installed launcher, never .factory: refused`);
  return branch;
}

const holderOf = (holder) => (typeof holder === 'string' && holder.trim() ? holder.trim() : (process.env.FACTORY_SESSION || '').trim() || null);

/**
 * Take the exclusive lease factory-config:<repo> for `holder` (a session name; default FACTORY_SESSION) and bring
 * the worktree's factory branch up to date with the gate. Not obtainable at once => LEASE_BUSY (the request is
 * withdrawn); a failed sync releases the lease again. Returns { resource, holder, branch, sync }.
 */
export async function acquireConfigLease(wt, { holder, home, base = 'gate', remote = 'origin', pid } = {}) {
  wt = path.resolve(wt);
  const who = holderOf(holder);
  if (!who) throw codedError('NO_HOLDER', 'the factory-config lease needs a holder: --holder <session name> (or FACTORY_SESSION)');
  const branch = assertNotInstall(assertFactoryBranch(wt, { remote }));
  const repo = repoNameOf(wt);
  const resource = configResource(repo);
  const effort = branch.slice(BRANCH_PREFIX.length);
  const r = await leaseRequest(home, { resource, kind: 'exclusive', holder: { session: who, effort, repo, ...(pid ? { pid } : {}) } });
  if (r.status !== 'granted') {
    await leaseRelease(home, { resource, session: who });
    const res = (await readLedger(home)).resources[resource];
    const by = (res?.holders || []).map((h) => `${h.session} (effort ${h.effort})`).join(', ') || 'another session';
    logConfig(home, { kind: 'lock_busy', repo, branch, holder: who, held_by: by });
    throw codedError('LEASE_BUSY', `${resource} is held by ${by}; not obtainable now. Try again after it is released`);
  }
  let sync;
  try {
    sync = syncWithGate(wt, { base, remote });
  } catch (err) {
    await leaseRelease(home, { resource, session: who });
    logConfig(home, { kind: 'sync_refused', repo, branch, holder: who, code: err.code, message: err.message });
    throw err;
  }
  logConfig(home, { kind: 'lock', repo, branch, holder: who, sync: sync.action, gate: sync.gate, head: git(wt, ['rev-parse', 'HEAD']).out });
  return { resource, holder: who, branch, sync };
}

/**
 * Refuse (LEASE_NOT_HELD) unless `holder` holds factory-config:<repo> and the factory branch has every `.factory/`
 * change of the gate (as of the last fetch). Called before any profile version or decisions line is written and
 * before every commit. Returns { resource, holder, branch }.
 */
export async function assertConfigLease(wt, { holder, home, base = 'gate', remote = 'origin' } = {}) {
  wt = path.resolve(wt);
  const branch = assertNotInstall(assertFactoryBranch(wt, { remote }));
  const who = holderOf(holder);
  const resource = configResource(repoNameOf(wt));
  const res = (await readLedger(home)).resources[resource];
  if (!who || !(res?.holders || []).some((h) => h.session === who)) {
    throw codedError('LEASE_NOT_HELD', `${who ? `${who} does not hold` : 'no holder given for'} ${resource}: nothing written. `
      + `Take it first: factory-commit.mjs lock <repo> --name <effort> --holder <session>`);
  }
  if (factoryState(wt, { base, remote }).missing) {
    throw codedError('STALE_FACTORY_BRANCH', `${branch} lacks .factory changes from ${base}: lock again to bring it up to date; nothing written`);
  }
  return { resource, holder: who, branch };
}

/** Release factory-config:<repo> held by `holder` (idempotent). */
export async function releaseConfigLease(wt, { holder, home } = {}) {
  wt = path.resolve(wt);
  const who = holderOf(holder);
  if (!who) throw codedError('NO_HOLDER', 'unlock needs --holder <session name> (or FACTORY_SESSION)');
  const repo = repoNameOf(wt);
  const r = await leaseRelease(home, { resource: configResource(repo), session: who });
  logConfig(home, { kind: 'unlock', repo, holder: who, released: r.released });
  return { resource: configResource(repo), holder: who, released: r.released };
}

/**
 * The effort's newest authority version must be approved and state factory_commit: ["orchestrator"] (D35, D53).
 * factory/adopt has no effort authority.
 */
export function assertFactoryCommitRight(branch, effortDir) {
  if (branch === `${BRANCH_PREFIX}adopt`) return null;
  let auth;
  try {
    auth = loadAuthority(effortDir);
  } catch (err) {
    throw codedError('NO_FACTORY_COMMIT_RIGHT', `authority in ${effortDir} is unreadable (${err.code || err.message}): nothing committed`);
  }
  if (!auth) throw codedError('NO_FACTORY_COMMIT_RIGHT', `no authority file in ${effortDir}: nothing on ${branch} is committed without one`);
  if (!auth.approved) {
    throw codedError('NO_FACTORY_COMMIT_RIGHT', `${auth.path} is not approved (no approved_by/approved_at): an unapproved authority grants nothing, factory_commit included; nothing committed`);
  }
  if (!hasFactoryCommitRight(auth.data)) {
    throw codedError('NO_FACTORY_COMMIT_RIGHT', `${auth.path} does not state factory_commit: ["orchestrator"]: nothing committed`);
  }
  return auth.path;
}

/**
 * Commit `.factory/` in a factory worktree; optionally push the branch with an explicit refspec.
 * Needs the factory-config lease (holder) and, for factory/<effort>, the authority right (effortDir, default the
 * worktree's parent). After a successful push the lease is released.
 * Returns { branch, worktree, committed, commit, files, pushed, lease }.
 */
export async function commitFactory(wt, { message, push = false, remote = 'origin', base = 'gate', holder, home, effortDir } = {}) {
  wt = path.resolve(wt);
  const branch = assertFactoryBranch(wt, { remote });
  if (branch === INSTALL_BRANCH) throw codedError('RESERVED_BRANCH', `${INSTALL_BRANCH} carries the installed launcher, not .factory: use commit-install`);
  assertFactoryCommitRight(branch, effortDir || path.dirname(wt));
  const lease = await assertConfigLease(wt, { holder, home, base, remote });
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
  logConfig(home, { kind: 'commit', repo: repoNameOf(wt), branch, holder: lease.holder, commit, files, pushed: !!pushed });
  // Commit + push done: the next write (any effort) may take the lease. Without --push it stays held.
  const released = pushed ? (await releaseConfigLease(wt, { holder: lease.holder, home })).released : false;
  return { branch, worktree: wt, committed: !!commit, commit, files, pushed, lease: released ? 'released' : 'held' };
}

/** Paths with uncommitted changes (staged, unstaged or untracked) in a worktree. */
function dirtyPaths(wt) {
  // Not through git(): its output is trimmed, and porcelain's leading status column may be a space.
  const r = spawnSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: wt, encoding: 'utf8', windowsHide: true });
  if (r.error || r.status !== 0) throw codedError('GIT_FAILED', `git status failed in ${wt}: ${r.error?.message || r.stderr}`);
  const parts = zlist(r.stdout);
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const xy = parts[i].slice(0, 2);
    out.push(parts[i].slice(3));
    if (xy[0] === 'R' || xy[0] === 'C') out.push(parts[++i]); // rename/copy: the source path follows
  }
  return out;
}

/**
 * Install mode (D37): commit the installed launcher on factory/install in its worktree. Only the allowlist
 * (INSTALL_PATHS) is staged and committed; any staged or dirty path outside it refuses (nothing committed), and the
 * commit's paths are checked again afterwards (undone if anything were outside). No .factory path ever. No change =>
 * nothing committed. Push only with `push`, by explicit refspec, never main or the default branch.
 * Returns { branch, worktree, committed, commit, files, pushed }.
 */
export function commitInstall(wt, { message, push = false, remote = 'origin' } = {}) {
  wt = path.resolve(wt);
  const branch = assertFactoryBranch(wt, { remote });
  if (branch !== INSTALL_BRANCH) throw codedError('NOT_INSTALL_BRANCH', `${wt} is on ${branch}; the launcher is committed only on ${INSTALL_BRANCH}`);
  const staged = () => zlist(git(wt, ['diff', '--cached', '--name-only', '-z']).out);
  const stray = [...new Set([...staged(), ...dirtyPaths(wt)])].filter((p) => !inInstall(p));
  if (stray.length) {
    throw codedError('OUTSIDE_INSTALL', `changes outside the install allowlist (${INSTALL_PATHS.join(', ')}) in ${wt}: ${stray.join(', ')}; nothing committed`);
  }
  const specs = INSTALL_PATHS.map((p) => p.replace(/\/$/, '')).filter((p) => existsSync(path.join(wt, p))
    || git(wt, ['ls-files', '--', p]).out);
  if (specs.length) git(wt, ['add', '-A', '--', ...specs.map((p) => `:(literal)${p}`)]);
  const files = staged();
  const outside = files.filter((p) => !inInstall(p));
  if (outside.length) {
    if (specs.length) git(wt, ['reset', '-q', '--', ...specs.map((p) => `:(literal)${p}`)]);
    throw codedError('OUTSIDE_INSTALL', `would commit paths outside the install allowlist: ${outside.join(', ')}; nothing committed`);
  }
  let commit = null;
  if (files.length) {
    git(wt, ['commit', '-q', '-m', message || 'factory: install the orchestrate launcher', '--', ...specs.map((p) => `:(literal)${p}`)]);
    const changed = zlist(git(wt, ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', '--root', 'HEAD']).out);
    const bad = changed.filter((p) => !inInstall(p));
    if (bad.length) {
      git(wt, ['reset', '-q', '--soft', 'HEAD~1']);
      throw codedError('OUTSIDE_INSTALL', `commit touched paths outside the install allowlist (${bad.join(', ')}); undone`);
    }
    commit = git(wt, ['rev-parse', 'HEAD']).out;
  }
  let pushed = null;
  if (push) {
    const remoteTip = git(wt, ['ls-remote', remote, `refs/heads/${branch}`], { allowFail: true }).out.split(/\s/)[0] || null;
    if (remoteTip !== git(wt, ['rev-parse', 'HEAD']).out) pushed = pushFactory(wt, { remote });
  }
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
  factory-commit.mjs lock <repo> --name N --holder S [--base gate] [--remote origin] [--home H]
        take the exclusive lease factory-config:<repo> for session S (default: FACTORY_SESSION) and bring
        factory/N up to date with the gate's .factory (fast-forward, or rebase of unpushed commits). Needed before
        any growth or adopt write and before commit. Busy, another factory branch not yet merged into the gate,
        pushed commits to rewrite, or a rebase conflict (aborted: hold for the owner) => refused, lease released
  factory-commit.mjs unlock <repo> --name N --holder S [--home H]
        release the lease (when nothing was written, or after holding for the owner)
  factory-commit.mjs commit <repo> --name N --holder S [-m "message"] [--push] [--base gate] [--remote origin] [--home H]
        needs the lease (and, for an effort, an approved newest authority version stating factory_commit: ["orchestrator"]);
        stage .factory only (git add -A -- .factory) in that worktree and commit it on factory/N;
        --push pushes refs/heads/factory/N to the same name on the remote, never main, then releases the lease
  factory-commit.mjs commit-install <repo> [-m "message"] [--push] [--base main] [--remote origin] [--home H]
        install mode: commit only .claude/skills/orchestrate/** and .claude/settings.json on factory/install
        (worktree <FACTORY_HOME>\\efforts\\<repo>\\install\\factory-wt, from main); anything else dirty refuses.
        Written by tools/install.mjs; the owner merges factory/install themselves (never the integrator)
  The <repo> is the main checkout (only git's worktree list changes there). Names: an effort, or "adopt"
  ("install" is install mode's own).`;

async function main(argv) {
  const [cmd, ...rest] = argv;
  const { pos, flags } = parseArgs(rest);
  const str = (k) => (typeof flags[k] === 'string' ? flags[k] : undefined);
  if (cmd === 'commit-install' && pos[0]) {
    const e = ensureWorktree(pos[0], { name: 'install', base: str('base') || 'main', remote: str('remote') || 'origin', home: str('home') });
    console.log(JSON.stringify(commitInstall(e.worktree, { message: str('message'), push: flags.push === true, remote: str('remote') || 'origin' }), null, 2));
    return 0;
  }
  if (!['path', 'ensure', 'lock', 'unlock', 'commit'].includes(cmd) || !pos[0] || !str('name')) { console.error(USAGE); return cmd ? 2 : 0; }
  const opts = { name: str('name'), base: str('base') || 'gate', remote: str('remote') || 'origin', home: str('home') };
  const holder = str('holder');
  if (cmd === 'path') { console.log(factoryWorktreePath(pos[0], opts.name, opts)); return 0; }
  if (cmd === 'unlock') {
    console.log(JSON.stringify(await releaseConfigLease(pos[0], { holder, home: opts.home }), null, 2));
    return 0;
  }
  const e = ensureWorktree(pos[0], opts);
  if (cmd === 'ensure') {
    console.log(JSON.stringify(e, null, 2));
    return 0;
  }
  if (cmd === 'lock') {
    const l = await acquireConfigLease(e.worktree, { holder, home: opts.home, base: opts.base, remote: opts.remote });
    console.log(JSON.stringify({ ...l, worktree: e.worktree }, null, 2));
    return 0;
  }
  const r = await commitFactory(e.worktree, {
    message: str('message'), push: flags.push === true, remote: opts.remote, base: opts.base, holder, home: opts.home,
  });
  console.log(JSON.stringify(r, null, 2));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => {
    console.error(`factory-commit: ${err.code ? `${err.code}: ` : ''}${err.message}`);
    process.exitCode = 1;
  });
}
