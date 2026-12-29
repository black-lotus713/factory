#!/usr/bin/env node
// Remove a finished item's working copies and local branches, and nothing that exists only on this machine (D81). A copy goes
// only when it has no uncommitted, untracked, or unexplained ignored file, and the git remote itself confirms it
// holds the commit. Anything else stays, with the reason.
import { existsSync, readdirSync } from 'node:fs';
import { cli, git, globMatch, isAncestor, parseArgs, path, print, sha, str, tryGit } from './lib/common.mjs';
import { DONE, itemDir, loadItem, logAction, sessionsOf } from './item.mjs';
import { loadSetup } from './setup.mjs';
import { healthOf, listAgents, matchAgents, readListing } from './agents.mjs';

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
  let agents = []; if (sessionsOf(home, id).some((s) => s.id)) agents = listAgents(listing());
  const live = new Set(sessionsOf(home, id).filter((s) => s.id && matchAgents(agents, s.id, { name: s.name }).some((a) => healthOf(a) !== 'gone' && a.status !== 'idle')).map((s) => s.name));
  for (const r of item.repos) {
    const disposable = loadSetup(r.dir).setup.cleanup.disposable;
    const root = path.join(itemDir(home, id), 'trees');
    for (const name of existsSync(root) ? readdirSync(root) : []) {
      const dir = path.join(root, name, r.name); if (!existsSync(dir)) continue;
      const why = live.has(name) ? `${name} is working in it` : whyKeep(r, dir, disposable);
      if (why) { kept.push({ what: dir, why }); continue; }
      // No --force unless only known build output is left; git itself refuses changed or untracked files.
      if (!dryRun) { const x = tryGit(r.dir, ['worktree', 'remove', dir]); if (x.code !== 0) { kept.push({ what: dir, why: x.err }); continue; } }
      removed.push(dir);
    }
    const used = git(r.dir, ['worktree', 'list', '--porcelain']).split('\n').filter((l) => l.startsWith('branch ')).map((l) => l.slice(7));
    for (const b of git(r.dir, ['for-each-ref', '--format=%(refname)', `refs/heads/item/${id}/`, ...(item.epoch > 1 ? [`refs/heads/item/${id}-e${item.epoch}/`] : [])]).split('\n').filter(Boolean)) {
      if (used.includes(b)) { if (!dryRun) kept.push({ what: `${r.name} ${b}`, why: 'a working copy uses it' }); continue; }
      const tip = sha(r.dir, b);
      if (!onRemote(r, tip)) { kept.push({ what: `${r.name} ${b}`, why: 'its commits aren\'t on the remote' }); continue; }
      if (!dryRun) git(r.dir, ['update-ref', '-d', b, tip]);
      removed.push(`${r.name} ${b}`);
    }
  }
  if (!dryRun && removed.length) logAction(home, id, { action: 'cleanup', by: 'cleanup', removed, kept });
  return { removed, kept };
}
cli(import.meta.url, 'cleanup', (argv) => { const { pos: [id], flags } = parseArgs(argv); if (!id) { console.error('usage: cleanup.mjs <item> [--dry-run] [--home H]'); return 2; } print(cleanup(str(flags.home), id, { dryRun: !!flags['dry-run'] })); return 0; });
