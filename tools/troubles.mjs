#!/usr/bin/env node
// What is going wrong on this machine right now: one entry per item and step, kept until it works again (D85). The owner hears when
// one starts, now and then while it lasts, and once when it is over. Only the tick writes the file, under its own lock.
import { atomicWriteJson, cli, homeDir, now, parseArgs, path, print, readJson, str } from './lib/common.mjs';
import { sha256 } from './lib/fsutil.mjs';
import { tell } from './news.mjs';

export const REMIND_MIN = 240;  // a trouble that lasts is told again this often
export const GOOD_ROUNDS = 3;   // and is over after this many good rounds in a row, so one that comes and goes stays one
const MAX_SIGS = 20;            // different errors told for one trouble, besides the reminders
const file = (home) => path.join(homeDir(home), 'machine', 'troubles.json');
const load = (home) => { try { return readJson(file(home), {}); } catch { return {}; } };
const save = (home, all) => atomicWriteJson(file(home), all);
export const keyOf = (scope, step) => `${scope ?? ''}:${step}`;
export const openTroubles = (home) => Object.entries(load(home)).map(([key, t]) => ({ key, ...t }));

const since = (iso) => (Date.now() - Date.parse(iso)) / 60000;
export const lasted = (min) => (min < 90 ? `${Math.max(1, Math.round(min))} min` : min < 48 * 60 ? `${Math.round(min / 60)} hours` : `${Math.round(min / 1440)} days`);

/**
 * It failed. `sig` is what makes it the same failure as last time; another one is told at once. `scope` keeps apart what `item` alone
 * doesn't. If the news can't be sent (the shared folder is gone), it stays untold and is tried again next time.
 */
export async function failed(home, { item = null, scope = item, step, text, sig = '', kind = 'trouble', back = null }) {
  const all = load(home); const key = keyOf(scope, step); const old = all[key]; const s = sha256(String(sig)).slice(0, 12);
  const t = { item, step, kind, text, back, since: old?.since ?? now(), last: now(), count: (old?.count || 0) + 1, good: 0, told: old?.told ?? {} };
  const times = Object.values(t.told).sort();
  const first = !times.length; const other = !(s in t.told) && times.length < MAX_SIGS; const again = !first && since(times.at(-1)) >= REMIND_MIN;
  all[key] = t; save(home, all);
  if (!first && !other && !again) return false;
  await tell(home, { kind, item, text: first || other ? text : `still, after ${lasted(since(t.since))}: ${text}`, needs_you: true });
  t.told[s] = now(); save(home, all);
  return true;
}

/** It worked. Over once it worked `rounds` times in a row. */
export async function worked(home, { scope = null, step }, { rounds = GOOD_ROUNDS } = {}) {
  const all = load(home); const key = keyOf(scope, step); const t = all[key];
  if (!t) return false;
  t.good += 1;
  if (t.good >= rounds) { await over(home, t); delete all[key]; }
  save(home, all);
  return !(key in all);
}
const over = (home, t) => tell(home, { kind: 'cleared', item: t.item, text: `${t.back ?? `${t.step} is working again`} (after ${lasted(since(t.since))})` });

/** Drop what no longer applies, such as a step of an item that moved away. One that had begun to work is told as over. */
export async function forget(home, gone) {
  for (const { key, ...t } of openTroubles(home).filter(gone)) {
    if (t.good > 0) await over(home, t);
    const all = load(home); delete all[key]; save(home, all);
  }
}

cli(import.meta.url, 'troubles', (argv) => {
  const all = openTroubles(str(parseArgs(argv).flags.home)); if (!all.length) print('nothing is failing');
  for (const t of all) print(`${t.item ? `[${t.item}] ` : ''}${t.text}  (${lasted(since(t.since))}, ${t.count} times)`);
  return 0;
});
