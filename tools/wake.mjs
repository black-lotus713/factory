#!/usr/bin/env node
// Wake a session with plain code (D81). A busy one is left alone: it reads its inbox at its next step. An idle one is
// stopped and resumed with the prompt; a stopped one is resumed. Its files hold everything, so nothing is lost.
import { appendLine, atomicWriteJson, cli, codedError, homeDir, now, parseArgs, path, print, readJsonl, str } from './lib/common.mjs';
import { itemDir, loadSession, sessionsFile } from './item.mjs';
import { checkSession, healthOf, listAgents, matchAgents, readListing, resolveFullId } from './agents.mjs';
import { claude, PROMPT_OK } from './start-effort.mjs';
import { getHold, holdActive } from './usage-limit.mjs';

export const MAX_PER_HOUR = 6;
const DEFAULT = 'Something changed. Read your brief, your status file, and your inbox, then carry on.';

export function wake(home, id, name, { prompt = DEFAULT, listing = readListing, check = checkSession } = {}) {
  const s = loadSession(home, id, name);
  if (!s?.id) throw codedError('NO_SESSION', `${name} was never launched on ${id}`);
  if (!PROMPT_OK.test(prompt)) throw codedError('BAD_PROMPT', 'plain words only: letters, digits, and . , : ; - / _');
  if (holdActive(new Date(), { hold: getHold({ home: homeDir(home) }) })) return { woken: false, why: 'the account is at its usage limit' };
  const agents = listAgents(listing());
  const hit = matchAgents(agents, s.id, { name });
  const a = hit.find((x) => healthOf(x) !== 'gone') || hit[0];
  // Only `waiting` is a prompt that hears nobody. `blocked` alone is a turn that ended waiting for an answer: its process
  // is idle, or already gone (then nothing is stopped first).
  const stuck = (x) => x?.status === 'waiting';
  const health = stuck(a) ? 'blocked' : healthOf({ ...a, state: undefined });
  if (health === 'blocked') return { woken: false, blocked: true, why: `${name} is waiting for a person inside a tool: claude attach ${name}` };
  if (a?.status === 'busy' && health === 'alive') return { woken: false, busy: true, why: 'busy: it reads its inbox at its next step' };
  const log = path.join(itemDir(home, id), 'wakes.jsonl');
  if (readJsonl(log).filter((w) => w.name === name && Date.now() - Date.parse(w.at) < 3600e3).length >= MAX_PER_HOUR) return { woken: false, stuck: true, why: `${name} was woken ${MAX_PER_HOUR} times in an hour` };
  const full = resolveFullId(agents, s.id, { name }).id;
  appendLine(log, { at: now(), name, prompt });
  if (health === 'alive') { const st = claude(['stop', full]); if (st.code !== 0) throw codedError('STOP_FAILED', `claude stop ${full}: ${st.err || st.out}`); }
  const r = claude(['--bg', '--resume', full, prompt], { cwd: s.cwd });
  if (r.code !== 0) throw codedError('RESUME_FAILED', `claude --bg --resume ${full}: ${r.err || r.out}`);
  const c = check(full, { name });
  // Back to waiting for an answer already is fine: it ran.
  if (!c.ok && (c.health !== 'blocked' || stuck(c))) throw codedError('NOT_ALIVE', `${name} didn't come back: ${c.reason}`);
  atomicWriteJson(sessionsFile(home, id, name), { ...s, woken: now() });
  return { woken: true, id: full };
}
cli(import.meta.url, 'wake', (argv) => {
  const { pos: [id, name], flags } = parseArgs(argv);
  if (!name) { console.error('usage: wake.mjs <item> <session> [--prompt "plain words"] [--home H]'); return 2; }
  print(wake(str(flags.home), id, name, { prompt: str(flags.prompt) })); return 0;
});
