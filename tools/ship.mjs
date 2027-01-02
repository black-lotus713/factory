#!/usr/bin/env node
// Decide what happens to a finished item. Pure reading, plain code:
//   worker  something isn't proven or passed yet
//   owner   it is consequential, or a repo hasn't opted in to automatic shipping
//   ship    every rule proven, every gate passed on these exact commits, nothing consequential
// Once it is over, the command says so instead: shipped, closed, or cancelled.
import { changedFiles, cli, globMatch, parseArgs, print, str } from './lib/common.mjs';
import { actionsOf, baseOf, DONE, heads, loadItem, subjectOf } from './item.mjs';
import { loadSetup } from './setup.mjs';
import { ownerApproved, records, specApproved, specData, status } from './gates.mjs';

/** Everything consequential about the item: what the spec declared, what the repo lists, what a reviewer added. */
export function consequential(home, item) {
  const out = []; const h = heads(item);
  for (const c of specData(home, item.id).consequential) out.push({ from: 'the spec', name: c.name, why: c.why });
  for (const r of item.repos) {
    const { setup } = loadSetup(r.dir);
    const files = changedFiles(r.dir, baseOf(r, h[r.name]), h[r.name]);
    for (const c of setup.consequential) {
      const hit = files.filter((f) => c.paths.some((g) => globMatch(g, f)));
      if (hit.length) out.push({ from: `${r.name}'s setup`, name: c.name, why: `changes ${hit.slice(0, 3).join(', ')}${hit.length > 3 ? ` and ${hit.length - 3} more` : ''}` });
    }
  }
  // A reviewer can add a human check, never take one away.
  for (const rec of records(home, item.id)) for (const f of rec.type === 'review' ? rec.flags || [] : []) out.push({ from: `reviewer ${rec.by}`, name: f, why: 'flagged in review' });
  return out;
}

export function decide(home, id) {
  const item = loadItem(home, id);
  const todo = [];
  const sp = specApproved(home, id); if (!sp.ok) todo.push(sp.why);
  for (const g of [...(item.kind === 'bug' ? ['plan'] : []), 'commit', 'proof', ...(item.repos.length > 1 ? ['preview'] : [])]) {
    const s = status(home, id, g); if (!s.passed) todo.push(s.why);
  }
  if (todo.length) return { action: 'worker', subject: null, reasons: todo, consequential: [] };
  const sub = subjectOf(item); const cons = consequential(home, item);
  if (ownerApproved(home, id, 'ship', sub)) return { action: 'ship', subject: sub, reasons: ['the owner approved these exact commits'], consequential: cons };
  const manual = item.repos.filter((r) => loadSetup(r.dir).setup.shipping.mode !== 'auto').map((r) => r.name);
  const reasons = [...cons.map((c) => `consequential: ${c.name} (${c.from}: ${c.why})`), ...(manual.length ? [`${manual.join(', ')}: the owner approves every merge (shipping.mode is owner)`] : [])];
  return reasons.length ? { action: 'owner', subject: sub, reasons, consequential: cons } : { action: 'ship', subject: sub, reasons: ['every rule is proven and nothing is consequential'], consequential: [] };
}

/** What to tell someone who asks: the decision, or how it ended. Only for showing: act.mjs and the tick use decide(). */
export function answer(home, id) {
  const item = loadItem(home, id);
  if (!DONE.includes(item.state)) return decide(home, id);
  const log = actionsOf(home, id); const merges = item.repos.map((r) => log.find((a) => a.action === 'merge' && a.repo === r.name)).filter(Boolean);
  const reasons = [...merges.map((m) => `${m.repo} merged into ${m.target} as ${String(m.merged).slice(0, 12)}`), ...log.filter((a) => a.action === 'release').map((a) => `${a.repo} released to ${a.name}`)];
  return { action: item.state, subject: merges.length ? merges.map((m) => `${m.repo}@${m.sha}`).join(',') : null, reasons: reasons.length ? reasons : [`it is ${item.state}, and nothing was merged`], consequential: [] };
}

/** Which yes of the owner's the item waits for, as the tick tells them by itself: spec, ship, release:<name>, or null. */
export function ownerWait(home, id) {
  if (!specApproved(home, id).ok) return status(home, id, 'spec').passed ? 'spec' : null;
  const item = loadItem(home, id); const log = actionsOf(home, id);
  if (!item.repos.every((r) => log.some((a) => a.action === 'merge' && a.repo === r.name))) return decide(home, id).action === 'owner' ? 'ship' : null;
  for (const r of item.repos) {
    const s = loadSetup(r.dir).setup.shipping;
    for (const rel of s.releases) {
      const mine = log.filter((a) => a.repo === r.name && a.name === rel.name); if (mine.some((a) => a.action === 'release')) continue;
      return mine.length || (!rel.owner && s.mode === 'auto') ? null : `release:${rel.name}`;
    }
  }
  return null;
}

cli(import.meta.url, 'ship', async (argv) => {
  const { pos: [id], flags } = parseArgs(argv);
  if (!id) { console.error('usage: ship.mjs <item> [--home H]   prints what happens to it next: worker, owner, or ship, or that it is over'); return 2; }
  const far = (await import('./view.mjs')).remoteView(str(flags.home), id);
  print(far ? { ...far.ship, mirror: far.mirror } : answer(str(flags.home), id)); return 0;
});
