#!/usr/bin/env node
// Remove a finished item's working copies and local branches, and nothing that exists only on this machine (D81). A copy goes
// only when it has no uncommitted, untracked, or unexplained ignored file, and the git remote itself confirms it
// holds the commit. Anything else stays, with the reason, and the tick looks again later: a session may still be finishing.
import { existsSync, readdirSync } from 'node:fs';
import { atomicWriteJson, cli, now, readJson, git, globMatch, isAncestor, parseArgs, path, print, sha, str, tryGit } from './lib/common.mjs';
import { sha256 } from './lib/fsutil.mjs';
import { actionsOf, DONE, itemDir, loadItem, logAction, sessionsOf } from './item.mjs';
import { loadSetup } from './setup.mjs';
import { listAgents, readListing } from './agents.mjs';
import { claude } from './start-effort.mjs';
import { pidAlive } from './leases.mjs';

export const RETRY_MIN = 15; // while something is kept, look again this often
export const MAX_TRIES = 100; // about a day; after that someone has to look
const inDir = (d, root) => { if (!d) return false; const r = path.relative(root, d); return !r.startsWith('..') && !path.isAbsolute(r); };
const isSession = (s, a) => [s.id, ...(s.was || [])].filter(Boolean).some((i) => a.ids.some((x) => x.startsWith(i)));
/** The sessions of an item in a listing: those it launched, and any other that runs in its folders. */
export function itemAgents(home, id, agents) {
  const ss = sessionsOf(home, id);
  return agents.filter((a) => ss.some((s) => isSession(s, a)) || inDir(a.raw.cwd, itemDir(home, id)));
}
/** Really running. A turn that ended with a question is listed as blocked long after its process went. */
const running = (a) => (a.pid ? pidAlive(a.pid) : a.status === 'busy');

const stateFile = (home, id) => path.join(itemDir(home, id), 'cleanup.json');
/** Is there anything left to clean up, and is it time to look again? */
export function cleanupState(home, id) {
  const s = readJson(stateFile(home, id), null);
  if (!s) { const last = actionsOf(home, id).filter((a) => a.action === 'cleanup').at(-1); return { done: !!last && !last.kept?.length, due: !last || last.kept?.length > 0 }; }
  return { done: s.done, due: !s.done && s.tries < MAX_TRIES && Date.now() - Date.parse(s.at) >= RETRY_MIN * 60000 };
}
/** Why things were kept, each reason once. A branch kept for a working copy has that copy's reason. */
export function whyKept(kept) {
  const all = [...new Set(kept.map((k) => k.why))]; const own = all.filter((w) => w !== COPY_USES);
  return (own.length ? own : all).join('; ');
}
const COPY_USES = 'a working copy uses it';

/** Is this commit on the remote, by the remote's own word right now? */
function onRemote(r, commit) {
  if (tryGit(r.dir, ['fetch', '-q', '--prune', r.remote]).code !== 0) return false;
  const tips = git(r.dir, ['ls-remote', '--heads', r.remote]).split('\n').map((l) => l.split(/\s+/)[0]).filter(Boolean);
  return tips.some((t) => sha(r.dir, t) && isAncestor(r.dir, commit, t));
}
function whyKeep(r, dir, disposable) {
  const st = tryGit(dir, ['status', '--porcelain', '-z', '--ignored=matching', '--untracked-files=all']);
  if (st.code !== 0) return `git can't read it: ${st.err}`;
  const rows = st.raw.split('\0').filter(Boolean);
  const loose = rows.filter((l) => !l.startsWith('!! ')); if (loose.length) return `uncommitted: ${loose.slice(0, 3).map((l) => l.slice(3)).join(', ')}`;
  const odd = rows.map((l) => l.slice(3)).filter((f) => !disposable.some((g) => globMatch(g, f) || globMatch(g, `${f}x`)));
  if (odd.length) return `ignored files that aren't build output: ${odd.slice(0, 3).join(', ')}`;
  return onRemote(r, git(dir, ['rev-parse', 'HEAD'])) ? null : 'its commits aren\'t on the remote';
}
export function cleanup(home, id, { dryRun = false, listing = readListing } = {}) {
  const item = loadItem(home, id); const removed = []; const kept = [];
  if (!DONE.includes(item.state)) return { removed, kept: [{ what: id, why: `the item is still ${item.state}` }] };
  const old = readJson(stateFile(home, id), { tries: 0 }); const mark = (x) => { if (!dryRun) atomicWriteJson(stateFile(home, id), { ...old, tries: old.tries + 1, at: now(), ...x }); };
  mark({ done: false });
  const look = () => (sessionsOf(home, id).some((s) => s.id) ? itemAgents(home, id, listAgents(listing())) : []);
  let agents = look(); const stopped = [];
  // The item is done, so sessions that only wait are over. One that is busy finishes first, and a window someone opened here is theirs.
  for (const a of dryRun ? [] : agents) {
    if (a.status === 'busy' || a.raw.kind === 'interactive' || !a.id || !(running(a) || ['idle', 'waiting'].includes(a.status))) continue;
    if (claude(['stop', a.id]).code === 0) stopped.push(a.name || a.id);
  }
  if (stopped.length) agents = look();
  const inIt = (name, dir) => { const s = sessionsOf(home, id).find((x) => x.name === name); return agents.some((a) => running(a) && ((s && isSession(s, a)) || inDir(a.raw.cwd, dir))); };
  for (const r of item.repos) {
    const disposable = loadSetup(r.dir).setup.cleanup.disposable;
    const root = path.join(itemDir(home, id), 'trees');
    for (const name of existsSync(root) ? readdirSync(root) : []) {
      const dir = path.join(root, name, r.name); if (!existsSync(dir)) continue;
      const why = inIt(name, path.join(root, name)) ? `${name} is working in it` : whyKeep(r, dir, disposable);
      if (why) { kept.push({ what: dir, why }); continue; }
      // No --force unless only known build output is left; git itself refuses changed or untracked files.
      if (!dryRun) { const x = tryGit(r.dir, ['worktree', 'remove', dir]); if (x.code !== 0) { kept.push({ what: dir, why: x.err }); continue; } }
      removed.push(dir);
    }
    const used = git(r.dir, ['worktree', 'list', '--porcelain']).split('\n').filter((l) => l.startsWith('branch ')).map((l) => l.slice(7));
    for (const b of git(r.dir, ['for-each-ref', '--format=%(refname)', `refs/heads/item/${id}/`, ...(item.epoch > 1 ? [`refs/heads/item/${id}-e${item.epoch}/`] : [])]).split('\n').filter(Boolean)) {
      if (used.includes(b)) { if (!dryRun) kept.push({ what: `${r.name} ${b}`, why: COPY_USES }); continue; }
      const tip = sha(r.dir, b);
      if (!onRemote(r, tip)) { kept.push({ what: `${r.name} ${b}`, why: 'its commits aren\'t on the remote' }); continue; }
      if (!dryRun) git(r.dir, ['update-ref', '-d', b, tip]);
      removed.push(`${r.name} ${b}`);
    }
  }
  const result = sha256(JSON.stringify(kept)); const changed = removed.length > 0 || (old.result !== undefined ? result !== old.result : kept.length > 0);
  mark({ done: !kept.length, result });
  if (!dryRun && changed) logAction(home, id, { action: 'cleanup', by: 'cleanup', removed, kept, ...(stopped.length ? { stopped } : {}) });
  return { removed, kept, stopped, changed, gave_up: kept.length > 0 && old.tries + 1 >= MAX_TRIES };
}
cli(import.meta.url, 'cleanup', (argv) => { const { pos: [id], flags } = parseArgs(argv); if (!id) { console.error('usage: cleanup.mjs <item> [--dry-run] [--home H]'); return 2; } print(cleanup(str(flags.home), id, { dryRun: !!flags['dry-run'] })); return 0; });
