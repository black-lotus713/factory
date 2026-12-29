#!/usr/bin/env node
// Look at an item's open PRs and report only what changed since the last look: comments, votes, conflicts, builds.
import { atomicWriteJson, cli, parseArgs, path, print, readJson, str } from './lib/common.mjs';
import { actionsOf, itemDir, loadItem, repoOf } from './item.mjs';
import { loadAdapter } from './setup.mjs';

/** Compare two looks at a PR. The first look reports what already waits there. */
export function changesIn(before, after) {
  const out = []; const b = before || { comments: [], votes: {}, checks: {}, mergeable: null, state: 'open' };
  for (const c of after.comments.filter((x) => !b.comments.includes(x.id))) out.push({ kind: 'comment', text: `${c.by} commented: ${c.text}` });
  for (const v of after.votes) if (b.votes[v.by] !== v.vote) out.push({ kind: 'vote', text: `${v.by} voted ${v.vote}` });
  for (const c of after.checks) if (c.state === 'fail' && b.checks[c.name] !== `fail:${after.head}`) out.push({ kind: 'build', text: `build ${c.name} failed` });
  if (after.mergeable === false && b.mergeable !== false) out.push({ kind: 'conflict', text: 'it conflicts with its target branch' });
  if (after.state !== b.state) out.push({ kind: after.state, text: `the PR is ${after.state}` });
  return out;
}
const remember = (s) => ({ comments: s.comments.map((c) => c.id), votes: Object.fromEntries(s.votes.map((v) => [v.by, v.vote])), checks: Object.fromEntries(s.checks.map((c) => [c.name, `${c.state}:${s.head}`])), mergeable: s.mergeable, state: s.state, head: s.head, draft: s.draft });

/** `deliver(change)` runs before the look is remembered, so a failed delivery is reported again next time. */
export async function watchItem(home, id, deliver) {
  const item = loadItem(home, id); const file = path.join(itemDir(home, id), 'prs.json'); const seen = readJson(file, {}); const all = [];
  const prs = new Map(actionsOf(home, id).filter((a) => a.action === 'pr-open').map((a) => [a.repo, a]));
  for (const [repo, a] of prs) {
    if (['merged', 'closed'].includes(seen[a.pr + repo]?.state)) continue;
    const r = repoOf(item, repo);
    const s = await (await loadAdapter(r.dir, { home })).prStatus({ dir: r.dir, pr: a.pr });
    const changes = changesIn(seen[a.pr + repo], s).map((c) => ({ ...c, repo, pr: a.pr, url: a.url }));
    if (changes.length) await deliver?.(changes);
    all.push(...changes); seen[a.pr + repo] = { ...remember(s), repo, pr: a.pr, url: a.url }; atomicWriteJson(file, seen);
  }
  return all;
}
cli(import.meta.url, 'watch-prs', async (argv) => { const { pos: [id], flags } = parseArgs(argv); if (!id) { console.error('usage: watch-prs.mjs <item> [--home H]'); return 2; } print(await watchItem(str(flags.home), id)); return 0; });
