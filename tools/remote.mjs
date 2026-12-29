#!/usr/bin/env node
// Steer an item's sessions from the orchestrator, whichever machine has the item (D83). Here it happens at once. For another
// machine it travels as mail from the primary, that machine's tick does it, and how it went comes back as news.
import { appendLine, cli, codedError, isPrimary, now, parseArgs, path, print, readConfig, readJson, readJsonl, str } from './lib/common.mjs';
import { itemDir, loadItem, loadSession, sessionsOf } from './item.mjs';
import { launch } from './launch.mjs';
import { wake } from './wake.mjs';
import { append } from './inbox.mjs';
import { machines, sendMail } from './machines.mjs';
import { getHold, holdActive } from './usage-limit.mjs';

export const REMOTE_ROLES = Object.freeze(['coordinator', 'helper']);
const RETRY_MIN = 10;

/** Which machine has the item now: its assignment, since this machine's own copy may be older. */
function machineOf(home, id) {
  const cfg = readConfig(home);
  const a = cfg.share ? readJson(path.join(cfg.share, 'assignments', `${id}.json`), null) : null;
  return a?.machine ?? loadItem(home, id).machine;
}

/** Do it on this machine. */
export async function perform(home, m, { wakeSession = wake, launchSession = launch } = {}) {
  if (m.do === 'start') {
    if (!REMOTE_ROLES.includes(m.role)) throw codedError('BAD_ROLE', `the orchestrator starts ${REMOTE_ROLES.join(' and ')} sessions; a coordinator starts the rest`);
    const s = await launchSession(home, m.item, { role: m.role, name: m.name, parent: 'orchestrator', instructions: m.text || '' });
    return `${s.name} started`;
  }
  if (m.do === 'say') {
    const s = loadSession(home, m.item, m.name);
    if (!s) throw codedError('NO_SESSION', `${m.item} has no session ${m.name}`);
    if (s.parent !== 'orchestrator') throw codedError('NOT_YOURS', `${m.name} answers to ${s.parent}: tell its coordinator`);
    await append(itemDir(home, m.item), m.name, { from: 'orchestrator', kind: m.ref ? 'ANSWER' : 'NEWS', ref: m.ref, text: m.text });
  } else if (m.do !== 'wake') throw codedError('BAD_COMMAND', `unknown command ${m.do}`);
  const w = await wakeSession(home, m.item, m.name);
  return `${m.do === 'say' ? `${m.name} has your message` : m.name}: ${w.woken ? 'woken' : w.why}`;
}

/** Do it wherever the item is. */
export async function steer(home, cmd, deps) {
  const cfg = readConfig(home); const to = machineOf(home, cmd.item);
  if (to === cfg.machine) return { done: await perform(home, cmd, deps) };
  if (!isPrimary(cfg)) throw codedError('NOT_PRIMARY', `only the orchestrator on ${cfg.primary} steers other machines`);
  const m = machines(home).find((x) => x.machine === to);
  sendMail(home, to, { type: 'steer', ...cmd });
  return { sent: to, note: m && m.silent_minutes <= 5 ? `${to} acts on its next round; news says how it went` : `${to} was last heard from ${m ? `${m.silent_minutes} minutes ago` : 'never'}: it acts when it is back` };
}

/** An item that arrived from another machine gets its coordinator by itself. Null when it already has one, or it is too soon to retry. */
export async function startArrived(home, item, { launchSession = launch } = {}) {
  if (!item.taken || sessionsOf(home, item.id).some((s) => s.role === 'coordinator' && s.id)) return null;
  if (holdActive(new Date(), { hold: getHold({ home }) })) return null;
  const log = path.join(itemDir(home, item.id), 'starts.jsonl'); const last = readJsonl(log).at(-1);
  if (last && Date.now() - Date.parse(last.at) < RETRY_MIN * 60000) return null;
  appendLine(log, { at: now() });
  const text = item.epoch > 1 ? 'This item moved here from another machine. Its earlier sessions are gone: what they did is in history/, gates.jsonl, and the work branches. Check where it stands, then carry on from there. Do not repeat what already passed.' : '';
  const name = `${item.id}-coord${item.epoch > 1 ? `-e${item.epoch}` : ''}`;
  await launchSession(home, item.id, { role: 'coordinator', name, parent: 'orchestrator', instructions: text });
  return name;
}

cli(import.meta.url, 'remote', async (argv) => {
  const { pos: [what, item, name], flags } = parseArgs(argv); const home = str(flags.home);
  if (!['start', 'say', 'wake'].includes(what) || !name || (what === 'say' && !str(flags.text))) {
    console.error('usage: remote.mjs start <item> <item>-<name> --role coordinator|helper [--text "<extra instructions>"]\n       remote.mjs say <item> <session> --text "<message>" [--ref <need id it answers>]\n       remote.mjs wake <item> <session>   [--home H]\nWorks for an item on any machine.');
    return 2;
  }
  print(await steer(home, { do: what, item, name, role: str(flags.role), text: str(flags.text), ref: str(flags.ref) })); return 0;
});
