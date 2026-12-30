#!/usr/bin/env node
// Session ids and post-launch checks (D69, the owner 2026-12-04, from effort first-effort).
//
// `claude --bg --resume <8-char id>` together with flags opened the interactive "Resume session" picker inside the
// background session, which then blocks forever ("No sessions match"). So everything that resumes passes the FULL
// session id, taken from `claude agents --json --all`, never the short id `claude --bg` prints (state.md and the
// status files keep recording the short id; it is resolved at resume time). And every launch or resume is checked
// right after in `claude agents --json --all`: a session listed `status: waiting` or `state: blocked` is a failed
// launch (it waits inside a tool or a picker and hears nobody), as is one that never shows up alive.
//
//   node tools/agents.mjs resolve <name or id> [--name N] [--agents-file F]
//       prints { id, name, status, state, pid } for the one session the reference names; exit 1 NOT_FOUND /
//       AMBIGUOUS / NO_FULL_ID (fail closed: never guess a session).
//   node tools/agents.mjs check <name or id> [--name N] [--wait S] [--agents-file F]
//       lists sessions until the session is alive (busy or idle, its process present if the listing gives a pid),
//       blocked, or --wait seconds (default 15) passed. Prints { health, ... }; exit 0 only when alive
//       (3 blocked, 4 gone or not listed, 1 error).
//
// Matching: a reference that looks like an id (hex, 6+ characters, dashes allowed) matches every session one of
// whose id fields starts with it; else, or when no id matches, it matches by name. With --name too, an id match
// must carry that name. More than one distinct session => AMBIGUOUS. The full id is the longest id field of the
// match (sessionId / session_id / id / ...), and it must look like a full id (a UUID, or 32+ hex characters).
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { sleepSync } from './lib/fsutil.mjs';
import { pidAlive } from './leases.mjs';

export const ID_LIKE = /^[0-9a-f][0-9a-f-]{5,}$/i;
export const FULL_ID = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f-]{32,})$/i;
export const CHECK_WAIT_S = 15;
export const CHECK_INTERVAL_MS = 3000;
const ID_FIELDS = ['sessionId', 'session_id', 'fullId', 'full_id', 'uuid', 'id', 'agentId', 'agent_id'];

const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });
const lower = (v) => (typeof v === 'string' ? v.toLowerCase() : null);

/**
 * Normalise `claude agents --json [--all]` output (array, { agents | sessions | data | items }, or JSONL) to
 * [{ name, ids, id, status, state, pid, raw }]: `ids` every id-looking field, `id` the longest (the full id when the
 * listing carries one). Unlike leases.parseAgents, entries without a name are kept (they can still match by id).
 */
export function listAgents(jsonText) {
  // PowerShell 5.1's Set-Content -Encoding UTF8 (the watchdog's listing file) writes a BOM.
  const text = String(jsonText ?? '').replace(/^\uFEFF/, '').trim();
  if (!text) return [];
  let raw;
  try { raw = JSON.parse(text); } catch {
    raw = [];
    for (const line of text.split(/\r?\n/)) { try { raw.push(JSON.parse(line)); } catch { /* skip */ } }
  }
  if (raw && !Array.isArray(raw)) raw = raw.agents ?? raw.sessions ?? raw.data ?? raw.items ?? [raw];
  if (!Array.isArray(raw)) return [];
  return raw.filter((a) => a && typeof a === 'object').map((a) => {
    const ids = [...new Set(ID_FIELDS.map((k) => a[k]).filter((v) => typeof v === 'string' && ID_LIKE.test(v)).map((v) => v.toLowerCase()))];
    const pid = [a.pid, a.processId, a.process_id].find((v) => Number.isInteger(Number(v)) && Number(v) > 0);
    return {
      name: a.name ?? a.sessionName ?? a.session_name ?? a.session ?? a.title ?? null,
      ids,
      id: ids.slice().sort((x, y) => y.length - x.length)[0] ?? null,
      status: lower(a.status ?? a.lifecycle ?? null),
      state: lower(a.state ?? a.activity ?? null),
      pid: pid == null ? null : Number(pid),
      raw: a,
    };
  });
}

/** The listing's entries a reference (name or id prefix) names, optionally narrowed to a name. */
export function matchAgents(agents, ref, { name } = {}) {
  const r = String(ref ?? '').trim();
  if (!r) return [];
  const want = name ? String(name) : null;
  let hits = [];
  if (ID_LIKE.test(r)) {
    const p = r.toLowerCase();
    hits = agents.filter((a) => a.ids.some((i) => i.startsWith(p)));
    if (want) hits = hits.filter((a) => a.name === want);
  }
  if (!hits.length) hits = agents.filter((a) => a.name === r && (!want || a.name === want));
  // One session may be listed twice (e.g. once per field set): distinct by full id.
  const seen = new Map();
  for (const a of hits) if (!seen.has(a.id ?? `name:${a.name}`)) seen.set(a.id ?? `name:${a.name}`, a);
  return [...seen.values()];
}

/**
 * Resolve a name or short id to the one session's full id. Throws NOT_FOUND, AMBIGUOUS (listing the candidates) or
 * NO_FULL_ID (the listing carries no full-looking id for it). Returns { id, name, status, state, pid }.
 */
export function resolveFullId(agents, ref, { name } = {}) {
  const hits = matchAgents(agents, ref, { name });
  if (!hits.length) throw fail('NOT_FOUND', `no session in claude agents --json --all matches ${JSON.stringify(ref)}${name ? ` with name ${name}` : ''}; nothing resumed`);
  if (hits.length > 1) {
    throw fail('AMBIGUOUS', `${hits.length} sessions match ${JSON.stringify(ref)}: ${hits.map((a) => `${a.name ?? '?'} ${a.id ?? '?'} (${a.status ?? '?'})`).join('; ')}. Pass the id recorded for it (and --name); nothing resumed`,
      { candidates: hits.map(({ name: n, id, status, state }) => ({ name: n, id, status, state })) });
  }
  const a = hits[0];
  if (!a.id || !FULL_ID.test(a.id)) throw fail('NO_FULL_ID', `the listing shows no full session id for ${a.name ?? ref} (ids: ${a.ids.join(', ') || 'none'}); nothing resumed`);
  return { id: a.id, name: a.name, status: a.status, state: a.state, pid: a.pid };
}

/**
 * busy/idle => alive; status waiting or state blocked => blocked (inside a tool or a picker, or its turn ended with
 * a question: wake.mjs tells them apart), but a busy session is working whatever its last state says;
 * anything else (stopped, done, not listed) => gone. A listed pid that is no longer running => gone.
 */
export function healthOf(agent, { isAlive = pidAlive } = {}) {
  if (!agent) return 'gone';
  if (agent.status === 'waiting' || (agent.state === 'blocked' && agent.status !== 'busy')) return 'blocked';
  if (agent.status === 'busy' || agent.status === 'idle') {
    if (agent.pid && !isAlive(agent.pid)) return 'gone';
    return 'alive';
  }
  return 'gone';
}

/** Run `claude agents --json --all` and return its text (throws AGENTS_UNAVAILABLE). */
export function readListing({ timeoutMs = 60000 } = {}) {
  const r = spawnSync('claude agents --json --all', { encoding: 'utf8', shell: true, windowsHide: true, timeout: timeoutMs });
  if (r.error || r.status !== 0) throw fail('AGENTS_UNAVAILABLE', `claude agents --json --all failed: ${r.error?.message || (r.stderr || '').trim() || `exit ${r.status}`}`);
  return r.stdout;
}

/**
 * The post-launch / post-resume check. `listing()` returns the agents text (default: claude agents --json --all).
 * Polls until the session named by `ref` (printed id, full id or name) is alive or blocked, or `waitS` passed.
 * Returns { ok, health, id, name, status, state, pid, reason }. Blocked is final at once (never retried).
 */
export function checkSession(ref, { name, waitS = CHECK_WAIT_S, intervalMs = CHECK_INTERVAL_MS, listing = readListing, isAlive = pidAlive, sleep = sleepSync } = {}) {
  const deadline = Date.now() + Math.max(0, waitS) * 1000;
  let last = { health: 'gone', reason: 'not listed' };
  for (;;) {
    const hits = matchAgents(listAgents(listing()), ref, { name });
    if (hits.length > 1) {
      // A copy and its stopped original can share a name: prefer a live or blocked one, never guess between two.
      const live = hits.filter((a) => healthOf(a, { isAlive }) !== 'gone');
      if (live.length !== 1) {
        return { ok: false, health: 'ambiguous', reason: `${hits.length} sessions match ${ref}: ${hits.map((a) => `${a.name} ${a.id} (${a.status})`).join('; ')}`, candidates: hits.map(({ name: n, id, status, state }) => ({ name: n, id, status, state })) };
      }
      hits.splice(0, hits.length, live[0]);
    }
    const a = hits[0] ?? null;
    const health = healthOf(a, { isAlive });
    const info = a ? { id: a.id, name: a.name, status: a.status, state: a.state, pid: a.pid } : {};
    if (health === 'alive') return { ok: true, health, ...info, reason: null };
    if (health === 'blocked') {
      return { ok: false, health, ...info, reason: `listed status ${a.status ?? '-'}, state ${a.state ?? '-'}: waiting inside a tool or picker for a human; it hears nobody. Not retried: tell the owner (claude attach ${a.name ?? ref})` };
    }
    last = { health, ...info, reason: a ? `listed status ${a.status ?? '-'}${a.pid ? `, pid ${a.pid} not running` : ''}` : 'not listed' };
    if (Date.now() >= deadline) return { ok: false, ...last };
    sleep(intervalMs);
  }
}

// ---------- CLI ----------

function parseArgs(argv) {
  const pos = []; const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const nxt = argv[i + 1];
      if (nxt === undefined || nxt.startsWith('--')) flags[a.slice(2)] = true; else { flags[a.slice(2)] = nxt; i++; }
    } else pos.push(a);
  }
  return { pos, flags };
}

const USAGE = `usage:
  agents.mjs resolve <name or id> [--name N] [--agents-file F]
      the one session's FULL id from claude agents --json --all (resume only with it: a short id with flags opens
      a blocking picker). Exit 1 with NOT_FOUND, AMBIGUOUS or NO_FULL_ID: nothing to resume, never guess.
  agents.mjs check <name or id> [--name N] [--wait S] [--agents-file F]
      right after every launch or resume: exit 0 alive; 3 blocked (status waiting / state blocked: report it,
      don't retry); 4 gone or not listed after --wait seconds (default ${CHECK_WAIT_S}).`;

async function main(argv) {
  const { pos, flags } = parseArgs(argv);
  const str = (k) => (typeof flags[k] === 'string' ? flags[k] : undefined);
  const [cmd, ref] = pos;
  if (!cmd || cmd === 'help' || flags.help) { console.error(USAGE); return cmd || flags.help ? 0 : 2; }
  if (!ref) { console.error(USAGE); return 2; }
  const listing = str('agents-file') ? () => readFileSync(str('agents-file'), 'utf8') : readListing;
  if (cmd === 'resolve') {
    console.log(JSON.stringify(resolveFullId(listAgents(listing()), ref, { name: str('name') }), null, 2));
    return 0;
  }
  if (cmd === 'check') {
    const waitS = str('wait') != null ? Number(str('wait')) : CHECK_WAIT_S;
    const r = checkSession(ref, { name: str('name'), waitS: Number.isFinite(waitS) ? waitS : CHECK_WAIT_S, listing });
    console.log(JSON.stringify(r, null, 2));
    if (!r.ok) console.error(`agents: ${r.health.toUpperCase()}: ${ref}: ${r.reason}`);
    return r.ok ? 0 : r.health === 'blocked' ? 3 : r.health === 'ambiguous' ? 1 : 4;
  }
  console.error(USAGE);
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => {
    console.error(`agents: ${err.code ? `${err.code}: ` : ''}${err.message}`);
    process.exitCode = 1;
  });
}
