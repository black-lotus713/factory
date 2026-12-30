#!/usr/bin/env node
// Wake a session with plain code (D81). A busy one is left alone: it reads its inbox at its next step. An idle one is
// stopped and resumed with the prompt; a stopped one is resumed. Its files hold everything, so nothing is lost.
import { appendLine, atomicWriteJson, cli, codedError, homeDir, now, parseArgs, path, print, readJson, readJsonl, str } from './lib/common.mjs';
import { isClosed, itemDir, loadItem, loadSession, sessionsFile } from './item.mjs';
import { checkSession, healthOf, listAgents, matchAgents, readListing, resolveFullId } from './agents.mjs';
import { claude, launchedId, PROMPT_OK } from './start-effort.mjs';
import { getHold, holdActive } from './usage-limit.mjs';

export const MAX_PER_HOUR = 6;   // wakes that led to nothing: no status written, nothing in the inbox read
export const MAX_ALL = 30;       // any wakes, however well they went
/** What a session leaves behind when it gets something done. */
const progress = (dir, name) => `${readJson(path.join(dir, 'status', `${name}.json`), null)?.updated ?? '-'} ${readJson(path.join(dir, 'inbox', `${name}.ack.json`), null)?.acked ?? 0}`;
/** Why it may not be woken again yet, or null. */
function limited(log, name, mark) {
  const w = readJsonl(log).filter((x) => x.name === name && Date.now() - Date.parse(x.at) < 3600e3);
  const idle = w.filter((x, i) => x.mark !== undefined && x.mark === (i + 1 < w.length ? w[i + 1].mark : mark));
  for (const [hits, max, how] of [[idle, MAX_PER_HOUR, ' and did nothing'], [w, MAX_ALL, '']]) {
    if (hits.length >= max) return `${name} was woken ${max} times in an hour${how}: next try after ${new Date(Date.parse(hits[hits.length - max].at) + 3600e3).toISOString().slice(11, 16)} UTC`;
  }
  return null;
}
const DEFAULT = 'Something changed. Read your brief, your status file, and your inbox, then carry on.';

export function wake(home, id, name, { prompt = DEFAULT, listing = readListing, check = checkSession } = {}) {
  const s = loadSession(home, id, name);
  if (!s?.id) throw codedError('NO_SESSION', `${name} was never launched on ${id}`);
  if (isClosed(loadItem(home, id))) return { woken: false, why: `${id} is closed` };
  if (!PROMPT_OK.test(prompt)) throw codedError('BAD_PROMPT', 'plain words only: letters, digits, and . , : ; - / _');
  if (holdActive(new Date(), { hold: getHold({ home: homeDir(home) }) })) return { woken: false, why: 'the account is at its usage limit' };
  const agents = listAgents(listing());
  const hit = matchAgents(agents, s.id);
  const a = hit.find((x) => healthOf(x) !== 'gone') || hit[0];
  // Only `waiting` is a prompt that hears nobody. `blocked` alone is a turn that ended waiting for an answer: its process
  // is idle, or already gone (then nothing is stopped first).
  const stuck = (x) => x?.status === 'waiting';
  const health = stuck(a) ? 'blocked' : healthOf({ ...a, state: undefined });
  if (health === 'blocked') return { woken: false, blocked: true, why: `${name} is waiting for a person inside a tool: claude attach ${name}` };
  if (a?.status === 'busy' && health === 'alive') return { woken: false, busy: true, why: 'busy: it reads its inbox at its next step' };
  const dir = itemDir(home, id); const log = path.join(dir, 'wakes.jsonl'); const mark = progress(dir, name);
  const why = limited(log, name, mark);
  if (why) return { woken: false, stuck: true, why };
  const full = resolveFullId(agents, s.id).id; const at = now();
  appendLine(log, { at, name, prompt, mark });
  if (health === 'alive') { const st = claude(['stop', full]); if (st.code !== 0) throw codedError('STOP_FAILED', `claude stop ${full}: ${st.err || st.out}`); }
  const r = claude(['--bg', '--resume', full, prompt], { cwd: s.cwd });
  if (r.code !== 0) throw codedError('RESUME_FAILED', `claude --bg --resume ${full}: ${r.err || r.out}`);
  // Claude Code sometimes carries a conversation on as a copy, under a new id and a name of its own, and leaves the old one
  // stopped. The copy is the session from then on: resuming the old one again would start from before its last turn.
  const printed = launchedId(`${r.out}\n${r.err}`);
  let live = printed && !full.startsWith(printed) ? printed : full; let c = check(live);
  const ran = () => c.ok || (c.health === 'blocked' && !stuck(c)); // back to waiting for an answer already is fine: it ran
  if (!ran() && live === full) {
    const copy = listAgents(listing()).find((x) => x.id && x.id !== full && x.raw.cwd && !path.relative(s.cwd, x.raw.cwd) && Number(x.raw.startedAt) >= Date.parse(at));
    if (copy) { live = copy.id; c = check(live); }
  }
  // Or it did its work and was gone before anyone looked: what it wrote since then says so.
  const wrote = () => ['', '.heartbeat'].some((k) => (readJson(path.join(dir, 'status', `${name}${k}.json`), null)?.updated ?? '') > at);
  if (!ran() && !(c.health === 'gone' && wrote())) throw codedError('NOT_ALIVE', `${name} didn't come back: ${c.reason}`);
  atomicWriteJson(sessionsFile(home, id, name), { ...s, ...(live === full ? {} : { id: live, was: [...(s.was || []), s.id] }), woken: now() });
  return { woken: true, id: live, ...(live === full ? {} : { copy_of: full }) };
}
cli(import.meta.url, 'wake', (argv) => {
  const { pos: [id, name], flags } = parseArgs(argv);
  if (!name) { console.error('usage: wake.mjs <item> <session> [--prompt "plain words"] [--home H]'); return 2; }
  print(wake(str(flags.home), id, name, { prompt: str(flags.prompt) })); return 0;
});
