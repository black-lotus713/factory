#!/usr/bin/env node
// Steer an item's sessions from the orchestrator, whichever machine has the item (D83). Here it happens at once. For another
// machine it travels as mail from the primary, that machine's tick does it, and how it went comes back as news.
import { appendLine, cli, codedError, homeDir, isPrimary, now, parseArgs, path, print, readConfig, readJson, readJsonl, str } from './lib/common.mjs';
import { withLock } from './lib/lock.mjs';
import { actionsOf, DONE, itemDir, loadItem, loadSession, logAction, sessionsOf, setState } from './item.mjs';
import { listAgents, readListing } from './agents.mjs';
import { claude } from './start-effort.mjs';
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

/**
 * End an item on the owner's word. The state goes first, so nothing starts, wakes, or merges it from here on; then its
 * sessions stop, copies the factory never registered included. Branches and working copies stay.
 */
async function close(home, id, { words, listing }) {
  const cfg = readConfig(home); const it = loadItem(home, id);
  if (it.machine !== cfg.machine) throw codedError('OTHER_MACHINE', `${id} moved to ${it.machine}: close it again`);
  if (!words) throw codedError('NO_WORDS', 'say what the owner said: --words');
  const merged = actionsOf(home, id).filter((a) => a.action === 'merge').map((a) => a.repo);
  if (!DONE.includes(it.state)) await setState(home, id, 'closed');
  const stopped = []; const failed = []; const ids = sessionsOf(home, id).flatMap((s) => [s.id, ...(s.was || [])]).filter(Boolean);
  const inItem = (d) => { const r = d ? path.relative(itemDir(home, id), d) : '..'; return !r.startsWith('..') && !path.isAbsolute(r); };
  try {
    for (const a of listAgents(listing())) {
      if (!['busy', 'idle', 'waiting'].includes(a.status) || !(ids.some((i) => a.ids.some((x) => x.startsWith(i))) || inItem(a.raw.cwd))) continue;
      const r = claude(['stop', a.id]); (r.code === 0 ? stopped : failed).push(a.name || a.id);
    }
  } catch (err) { failed.push(`any session (${err.message})`); }
  logAction(home, id, { action: 'close', by: 'owner', words, was: it.state, stopped, failed });
  const text = [it.state === 'shipped' ? 'it had already shipped, so there was nothing to close' : DONE.includes(it.state) ? `it was already ${it.state}` : 'closed',
    it.state !== 'shipped' && merged.length && `but already merged: ${merged.join(', ')}`, stopped.length ? `stopped ${stopped.join(', ')}` : 'no session was running',
    failed.length && `couldn't stop ${failed.join(', ')}`].filter(Boolean).join('; ');
  return { text, needs_you: failed.length > 0 || merged.length > 0 || it.state === 'shipped' };
}

/** Do it on this machine. Returns what happened, as text or { text, needs_you }. */
export async function perform(home, m, { wakeSession = wake, launchSession = launch, listing = readListing } = {}) {
  if (m.do === 'close') return close(home, m.item, { words: m.words, listing });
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
  // A close waits for the round that is running, which may be merging this very item.
  if (to === cfg.machine) return { done: cmd.do === 'close' ? await withLock(path.join(homeDir(home), 'machine', 'tick.lock'), () => perform(home, cmd, deps), { timeoutMs: 180000, staleMs: 3 * 3600e3 }) : await perform(home, cmd, deps) };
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
  if (last && !last.untrusted && Date.now() - Date.parse(last.at) < RETRY_MIN * 60000) return null;
  appendLine(log, { at: now() });
  const text = item.epoch > 1 ? 'This item moved here from another machine. Its earlier sessions are gone: what they did is in history/, gates.jsonl, and the work branches. Check where it stands, then carry on from there. Do not repeat what already passed.' : '';
  const name = `${item.id}-coord${item.epoch > 1 ? `-e${item.epoch}` : ''}`;
  try { await launchSession(home, item.id, { role: 'coordinator', name, parent: 'orchestrator', instructions: text }); } catch (err) {
    // Nothing was started, and only the owner can fix it: look again every round, so it starts soon after they do.
    if (err.code === 'NOT_TRUSTED') appendLine(log, { at: now(), untrusted: true });
    throw err;
  }
  return name;
}

cli(import.meta.url, 'remote', async (argv) => {
  const { pos: [what, item, name], flags } = parseArgs(argv); const home = str(flags.home);
  if (!['start', 'say', 'wake', 'close'].includes(what) || !item || (what === 'close' ? !str(flags.words) : !name) || (what === 'say' && !str(flags.text))) {
    console.error('usage: remote.mjs start <item> <item>-<name> --role coordinator|helper [--text "<extra instructions>"]\n       remote.mjs say <item> <session> --text "<message>" [--ref <need id it answers>]\n       remote.mjs wake <item> <session>\n       remote.mjs close <item> --words "<what the owner said>"   ends it without shipping and stops its sessions   [--home H]\nWorks for an item on any machine.');
    return 2;
  }
  print(await steer(home, { do: what, item, name, role: str(flags.role), text: str(flags.text), ref: str(flags.ref), words: str(flags.words) })); return 0;
});
