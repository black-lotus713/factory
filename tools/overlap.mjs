#!/usr/bin/env node
// Which open items change the same code? Plain git, per repo: same file, and whether the changed lines touch.
import { cli, git, parseArgs, print, sha, str } from './lib/common.mjs';
import { baseOf, branchFor, DONE, listItems } from './item.mjs';

/** { file: [[from, to], ...] }: the lines (of the base version) a branch changes. */
function ranges(r, base, head) {
  const out = {}; let f = null;
  for (const l of git(r.dir, ['diff', '-U0', '--no-color', '--no-ext-diff', '--no-renames', base, head]).split('\n')) {
    if (l.startsWith('--- ')) f = l.slice(4) === '/dev/null' ? null : l.slice(6);
    else if (l.startsWith('+++ ')) { if (l.slice(4) !== '/dev/null') f = l.slice(6); if (f) out[f] ??= []; } else if (f && l.startsWith('@@')) {
      const [, a, n] = /^@@ -(\d+)(?:,(\d+))?/.exec(l); const from = Number(a); out[f].push([from, from + Math.max(1, Number(n ?? 1)) - 1]);
    }
  }
  return out;
}
export function overlaps(home) {
  const byRepo = {};
  for (const it of listItems(home).filter((i) => !DONE.includes(i.state))) {
    for (const r of it.repos) {
      // The branch here, or as last fetched when the item runs on another machine.
      const head = sha(r.dir, `refs/heads/${branchFor(it)}`) || sha(r.dir, `refs/remotes/${r.remote}/${branchFor(it)}`);
      if (head) (byRepo[r.name] ??= []).push({ item: it.id, r, head, base: baseOf(r, head) });
    }
  }
  const out = [];
  for (const [repo, xs] of Object.entries(byRepo)) {
    for (let i = 0; i < xs.length; i++) for (let j = i + 1; j < xs.length; j++) {
      // Both against one base, so line numbers mean the same thing.
      const base = git(xs[i].r.dir, ['merge-base', xs[i].base, xs[j].base]);
      const a = ranges(xs[i].r, base, xs[i].head); const b = ranges(xs[j].r, base, xs[j].head);
      for (const file of Object.keys(a).filter((x) => b[x])) {
        out.push({ repo, file, items: [xs[i].item, xs[j].item], same_lines: a[file].some(([p, q]) => b[file].some(([s, t]) => p <= t + 1 && s <= q + 1)) });
      }
    }
  }
  return out;
}
cli(import.meta.url, 'overlap', (argv) => { const o = overlaps(str(parseArgs(argv).flags.home)); if (!o.length) print('no open items change the same files'); for (const x of o) print(`${x.repo}: ${x.file}: ${x.items.join(' and ')}${x.same_lines ? ' change the same lines' : ''}`); return 0; });
