#!/usr/bin/env node
// News for the attended orchestrator: what happened, and what needs the owner. Written by plain code, read by the
// orchestrator. `wait` returns as soon as there is news, so the session sleeps until then and costs nothing (D81).
import { appendLine, atomicWriteJson, cli, homeDir, isPrimary, now, parseArgs, path, print, readConfig, readJson, readJsonl, str } from './lib/common.mjs';
import { sleep } from './lib/lock.mjs';

const dir = (home) => path.join(homeDir(home), 'orchestrator');
const file = (home) => path.join(dir(home), 'news.jsonl');
const seenFile = (home) => path.join(dir(home), 'news-seen.json');

/** Add news. `key` makes it once-only. A helper machine's news travels to the primary. */
export async function tell(home, { kind, item = null, text, needs_you = false, key = null, from = null }) {
  const cfg = readConfig(home);
  if (key && readJsonl(file(home)).some((n) => n.key === key)) return null;
  const rec = { at: now(), machine: from || cfg.machine, kind, item, text, needs_you, ...(key ? { key } : {}) };
  // Sent first: if the shared folder is gone this throws with nothing noted, and the same news is tried again.
  if (!isPrimary(cfg) && !from) { const { sendMail } = await import('./machines.mjs'); sendMail(home, cfg.primary, { type: 'news', news: rec }); }
  appendLine(file(home), rec);
  return rec;
}
export const allNews = (home) => readJsonl(file(home));
export function unread(home) {
  const seen = readJson(seenFile(home), { count: 0 }).count;
  return { seen, news: readJsonl(file(home)).slice(seen) };
}
export function markRead(home, count) { atomicWriteJson(seenFile(home), { count, at: now() }); }

cli(import.meta.url, 'news', async (argv) => {
  const { pos: [cmd], flags } = parseArgs(argv); const home = str(flags.home);
  if (!['read', 'wait', 'peek'].includes(cmd)) { console.error('usage: news.mjs read | peek | wait [--minutes 60] [--home H]'); return 2; }
  const until = Date.now() + (Number(str(flags.minutes)) || 60) * 60000;
  while (cmd === 'wait' && !unread(home).news.length && Date.now() < until) await sleep(2000);
  const u = unread(home);
  if (!u.news.length) { print('no news'); return 0; }
  for (const n of u.news) print(`${n.needs_you ? 'NEEDS YOU' : 'news'}  ${n.item ? `[${n.item}] ` : ''}${n.text}  (${n.machine}, ${n.at})`);
  if (cmd === 'read') markRead(home, u.seen + u.news.length);
  return 0;
});
