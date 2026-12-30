#!/usr/bin/env node
// Inbox and doorbells (D49-D50; docs/design.md section 7). Library and CLI.
//
// Downward (parent -> child): the parent appends entries to <effort>\inbox\<child>.jsonl. Only the parent named in
// <effort>\sessions\<child>.parent may append (--from must match it). Entries: ANSWER <need id>, GRANT <lease>,
// REVOKE <lease>, REBASE, PAUSE, RESUME, ABORT, and MERGE <branch> (a hand-off to the integrator: a trigger for a
// merge it already holds, never a grant), each { seq, at, from, kind, ref?, text? }. The child reads the
// entries after its ack at every step boundary and acks the last one it acted on; the ack lives in
// <effort>\inbox\<child>.ack.json, written only by the child. The inbox outlives the child: a stopped and resumed
// child reads what it hadn't acked (messages queued for a stopped session are lost; this file isn't).
// A doorbell message to the child (`INBOX <seq>`) is only a hint to read the file: sent when the child is idle or
// holding, at most one outstanding per child (cleared once the child's ack reaches it). PAUSE, ABORT and REVOKE
// are written AND sent at once. Entries carry no authority: they narrow, never widen. An entry that would widen
// authority is refused on append and, if it is in the file anyway, ignored on read and logged in the ack file.
//
// Upward (child -> parent): the child's status file is the message; `DOORBELL <state> <updated>` (printed by
// tools/status.mjs) only says "read my file". The parent keeps the last `updated` it read per child in
// <effort>\inbox\<parent>.seen.json (its own file; survives restarts) and drops doorbells at or before it.
// `changed` reads every child whose file moved in one pass.
// A replacement parent lists a child's unacked entries from the former parent (`former`, read-only; the child sees
// them as INFO) and re-appends under its own name whatever is still needed (D59).
import path from 'node:path';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { atomicWriteJson, appendLine, readJson, readJsonl, codedError } from './lib/fsutil.mjs';
import { withLock } from './lib/lock.mjs';
import { answerNeed, readSnapshot, formatSnapshot } from './status.mjs';
import { parseAgents } from './leases.mjs';

export const KINDS = Object.freeze(['ANSWER', 'GRANT', 'REVOKE', 'REBASE', 'PAUSE', 'RESUME', 'ABORT', 'MERGE', 'NEWS']);
export const URGENT = Object.freeze(['PAUSE', 'ABORT', 'REVOKE']);
const NEEDS_REF = new Set(['ANSWER', 'GRANT', 'REVOKE', 'MERGE']);
const FIELDS = new Set(['seq', 'at', 'from', 'kind', 'ref', 'text']);
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const TEXT_MAX = 2000;
// Text that claims to hand over authority. Authority arrives only in a launch prompt naming an approved file.
const AUTH_RE = new RegExp([
  String.raw`\bauthority-v\d+`,
  String.raw`\bfactory_(commit|merge)\b`,
  String.raw`\bapproved_(by|at)\b`,
  String.raw`\b(grant|grants|granting|granted|give|gives|giving|add|adds|adding|extend|extends|widen|widens|raise|raises)\b[^.\n]{0,40}\bcategor(y|ies)\b`,
  String.raw`\bcategor(y|ies)\b[^.\n]{0,40}\b(granted|added|extended|widened|raised)\b`,
].join('|'), 'i');

const name = (n, what = 'session name') => {
  if (typeof n !== 'string' || !NAME_RE.test(n)) throw codedError('BAD_NAME', `invalid ${what}: ${JSON.stringify(n)}`);
  return n;
};
const inboxDir = (effortDir) => path.join(effortDir, 'inbox');
export const inboxFile = (effortDir, child) => path.join(inboxDir(effortDir), `${name(child)}.jsonl`);
export const ackFile = (effortDir, child) => path.join(inboxDir(effortDir), `${name(child)}.ack.json`);
export const seenFile = (effortDir, parent) => path.join(inboxDir(effortDir), `${name(parent, 'parent name')}.seen.json`);
const statusDir = (effortDir) => path.join(effortDir, 'status');
const stamp = (s) => { const t = Date.parse(s); return Number.isNaN(t) ? null : t; };
const notAfter = (a, b) => { // a <= b, for ISO stamps
  const ta = stamp(a); const tb = stamp(b);
  if (ta === null || tb === null) return typeof a === 'string' && typeof b === 'string' && a <= b;
  return ta <= tb;
};

/** The parent named in sessions\<child>.parent, or null. */
export function parentOf(effortDir, child) {
  const f = path.join(effortDir, 'sessions', `${name(child)}.parent`);
  if (!existsSync(f)) return null;
  return readFileSync(f, 'utf8').trim() || null;
}

/** Every child whose .parent file names `parent`. */
export function childrenOf(effortDir, parent) {
  const dir = path.join(effortDir, 'sessions');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.parent')).map((f) => f.slice(0, -'.parent'.length))
    .filter((c) => NAME_RE.test(c) && parentOf(effortDir, c) === parent).sort();
}

/** Why an entry would widen authority (or is not a valid narrowing entry), or null if it is fine. */
export function widening(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return 'not an entry object';
  const extra = Object.keys(entry).filter((k) => !FIELDS.has(k));
  if (extra.length) return `carries fields an inbox entry never has (${extra.join(', ')})`;
  if (!KINDS.includes(entry.kind)) return `unknown kind ${JSON.stringify(entry.kind)}`;
  if (entry.kind === 'GRANT' && typeof entry.ref === 'string' && (/^[A-Z]{1,2}$/.test(entry.ref) || /categor|authority/i.test(entry.ref))) {
    return `GRANT names a category or authority (${entry.ref}); GRANT is for leases only`;
  }
  for (const k of ['ref', 'text']) {
    if (typeof entry[k] === 'string' && AUTH_RE.test(entry[k])) return `${k} claims to change authority`;
  }
  return null;
}

function readAck(effortDir, child) {
  const a = readJson(ackFile(effortDir, child), null);
  return { child, acked: Number.isInteger(a?.acked) ? a.acked : 0, at: a?.at ?? null, ignored: Array.isArray(a?.ignored) ? a.ignored : [] };
}

const readSeen = (effortDir, parent) => {
  const s = readJson(seenFile(effortDir, parent), null);
  return { parent, children: s?.children && typeof s.children === 'object' ? s.children : {}, refused: Array.isArray(s?.refused) ? s.refused : [] };
};
const writeSeen = (effortDir, seen) => atomicWriteJson(seenFile(effortDir, seen.parent), seen);
const seenLock = (effortDir, parent) => `${seenFile(effortDir, parent)}.lock`;

/**
 * The calling session must be `who`: --as and FACTORY_SESSION, when given, must agree. With `required`, one of
 * them must be given (a child's own files: the ack is written only by the child).
 */
function assertCaller(who, as, code, { required = false } = {}) {
  const env = (process.env.FACTORY_SESSION || '').trim();
  if (as && as !== who) throw codedError(code, `caller ${as} is not ${who}`);
  if (env && env !== who) throw codedError(code, `FACTORY_SESSION is ${env}, not ${who}`);
  if (required && !as && !env) throw codedError(code, `say who you are: --as ${who} (or FACTORY_SESSION)`);
}

/** Look a child up in a `claude agents --json` listing: 'idle' | 'busy' | 'unreachable' | 'stopped' | 'unknown'. */
export function agentStatus(agents, child) {
  if (!agents) return 'unknown';
  const a = agents.find((x) => x.name === child);
  if (!a) return 'stopped';
  if (a.status === 'waiting' && a.state === 'blocked') return 'unreachable';
  if (a.status === 'idle') return 'idle';
  if (a.status === 'busy' || a.state === 'working') return 'busy';
  if (a.status === 'stopped' || a.status === 'exited' || a.state === 'done') return 'stopped';
  return 'unknown';
}

/** Decide whether to ring the child now (and record it). Caller holds the seen lock. */
function decideRing(effortDir, seen, child, seq, { kind, agents, resend = false }) {
  const rec = seen.children[child] ?? (seen.children[child] = {});
  const ack = readAck(effortDir, child).acked;
  const urgent = URGENT.includes(kind);
  const msg = `INBOX ${seq}${urgent ? ` ${kind}` : ''}`;
  if (urgent) {
    rec.doorbell = seq; rec.doorbell_at = new Date().toISOString();
    return { ring: true, urgent: true, message: msg, line: `SEND NOW to ${child}: ${msg}` };
  }
  if (!resend && Number.isInteger(rec.doorbell) && rec.doorbell > ack) {
    return { ring: false, line: `no doorbell: INBOX ${rec.doorbell} to ${child} is still outstanding (acked ${ack}); it reads entry ${seq} with it` };
  }
  const st = agentStatus(agents, child);
  if (st === 'busy') return { ring: false, line: `no doorbell: ${child} is busy and reads its inbox at its next step boundary` };
  if (st === 'unreachable') return { ring: false, line: `no doorbell: ${child} is waiting inside a tool (unreachable): escalate` };
  if (st === 'stopped') return { ring: false, line: `no doorbell: ${child} is not running; it reads its inbox when resumed` };
  rec.doorbell = seq; rec.doorbell_at = new Date().toISOString();
  return { ring: true, urgent: false, message: msg, line: `RING ${child}: ${msg}` };
}

/**
 * Append an entry for `child`, from its parent. Refuses NOT_PARENT (from is not the .parent), WIDENS_AUTHORITY
 * (logged in the parent's seen file; nothing appended), BAD_ENTRY. Returns { entry, doorbell }.
 */
export async function append(effortDir, child, { from, kind, ref, text, agents = null } = {}) {
  name(child);
  const parent = parentOf(effortDir, child);
  if (!parent) throw codedError('NO_PARENT_FILE', `no sessions\\${child}.parent in ${effortDir}`);
  if (from !== parent) throw codedError('NOT_PARENT', `${child}'s parent is ${parent}, not ${from}: only the parent writes its inbox`);
  assertCaller(parent, null, 'NOT_PARENT');
  const entry = { kind: typeof kind === 'string' ? kind.toUpperCase() : kind };
  if (ref != null && ref !== true) entry.ref = String(ref);
  if (text != null && text !== true) entry.text = String(text);
  if (!KINDS.includes(entry.kind)) throw codedError('BAD_ENTRY', `kind must be one of ${KINDS.join(', ')}`);
  if (NEEDS_REF.has(entry.kind) && !entry.ref) throw codedError('BAD_ENTRY', `${entry.kind} needs --ref (${entry.kind === 'ANSWER' ? 'the need id' : entry.kind === 'MERGE' ? 'the branch' : 'the lease'})`);
  if ((entry.text || '').length > TEXT_MAX || /[\r\n]/.test(entry.ref || '')) throw codedError('BAD_ENTRY', `text over ${TEXT_MAX} characters or a multi-line ref`);
  const why = widening(entry);
  return withLock(seenLock(effortDir, parent), async () => {
    const seen = readSeen(effortDir, parent);
    if (why) {
      seen.refused.push({ at: new Date().toISOString(), child, entry, reason: why });
      writeSeen(effortDir, seen);
      throw codedError('WIDENS_AUTHORITY', `refused (${why}): inbox entries narrow, never widen; authority arrives only in a launch prompt. Logged in ${seenFile(effortDir, parent)}`);
    }
    const file = inboxFile(effortDir, child);
    const last = readJsonl(file).reduce((m, e) => Math.max(m, Number.isInteger(e?.seq) ? e.seq : 0), 0);
    const full = { seq: last + 1, at: new Date().toISOString(), from: parent, ...entry };
    appendLine(file, full);
    const doorbell = decideRing(effortDir, seen, child, full.seq, { kind: full.kind, agents });
    writeSeen(effortDir, seen);
    return { entry: full, doorbell };
  });
}

/**
 * The child's view: entries after its ack. Valid entries from its current parent are `entries`; widening ones
 * are `ignored` (and, with record, logged in the ack file); entries from anyone else are `info` (not obeyed).
 */
export function read(effortDir, child, { as, record = false } = {}) {
  name(child);
  if (record) assertCaller(child, as, 'NOT_CHILD', { required: true });
  const parent = parentOf(effortDir, child);
  const ack = readAck(effortDir, child);
  const all = readJsonl(inboxFile(effortDir, child));
  const last = all.reduce((m, e) => Math.max(m, Number.isInteger(e?.seq) ? e.seq : 0), 0);
  const entries = []; const ignored = []; const info = [];
  for (const e of all) {
    if (!Number.isInteger(e?.seq) || e.seq <= ack.acked) continue;
    const why = widening(e);
    if (why) ignored.push({ seq: e.seq, kind: e.kind ?? null, reason: why });
    else if (e.from !== parent) info.push({ ...e, note: `from ${e.from}, not your parent ${parent}: information only` });
    else entries.push(e);
  }
  if (record && ignored.length) {
    const known = new Set(ack.ignored.map((i) => i.seq));
    const fresh = ignored.filter((i) => !known.has(i.seq)).map((i) => ({ ...i, logged_at: new Date().toISOString() }));
    if (fresh.length) atomicWriteJson(ackFile(effortDir, child), { child, acked: ack.acked, at: ack.at, ignored: [...ack.ignored, ...fresh] });
  }
  return { child, parent, acked: ack.acked, last, entries, ignored, info };
}

/** The child acks every entry up to seq (monotonic; never past the last entry). Written only by the child. */
export function ack(effortDir, child, seq, { as } = {}) {
  name(child);
  assertCaller(child, as, 'NOT_CHILD', { required: true });
  if (!Number.isInteger(seq) || seq < 0) throw codedError('BAD_SEQ', `seq must be a non-negative integer`);
  const cur = readAck(effortDir, child);
  const last = readJsonl(inboxFile(effortDir, child)).reduce((m, e) => Math.max(m, Number.isInteger(e?.seq) ? e.seq : 0), 0);
  if (seq > last) throw codedError('BAD_SEQ', `seq ${seq} is past the last entry (${last})`);
  if (seq <= cur.acked) return { ...cur, changed: false };
  const next = { child, acked: seq, at: new Date().toISOString(), ignored: cur.ignored };
  atomicWriteJson(ackFile(effortDir, child), next);
  if (existsSync(path.join(effortDir, 'item.json'))) settle(effortDir, child, cur, seq);
  return { ...next, changed: true };
}
/** Item sessions (v2): reading the answer to a question closes the question, so nobody is asked it again. */
function settle(effortDir, child, cur, seq) {
  const dir = path.join(effortDir, 'status');
  for (const e of readJsonl(inboxFile(effortDir, child))) {
    if (e?.kind !== 'ANSWER' || !e.ref || e.seq <= cur.acked || e.seq > seq || cur.ignored.includes(e.seq)) continue;
    if (readSnapshot(dir, child)?.needs?.some((n) => n.id === e.ref)) answerNeed(dir, child, e.ref, { answer: e.text, answered_by: e.from });
  }
}

/**
 * Parent side, upward: handle a doorbell `DOORBELL <state> <stamp>` from child. A stamp at or before the last
 * read is dropped; otherwise the child's CURRENT status file is read and its `updated` recorded.
 */
export async function doorbellUp(effortDir, child, { by, stamp: st } = {}) {
  name(child);
  if (parentOf(effortDir, child) !== by) throw codedError('NOT_PARENT', `${child}'s parent is ${parentOf(effortDir, child)}, not ${by}: its doorbells are information for you`);
  assertCaller(by, null, 'NOT_PARENT');
  return withLock(seenLock(effortDir, by), async () => {
    const seen = readSeen(effortDir, by);
    const rec = seen.children[child] ?? (seen.children[child] = {});
    if (st && rec.read && notAfter(st, rec.read)) return { child, action: 'drop', stamp: st, read: rec.read };
    const snap = readSnapshot(statusDir(effortDir), child);
    if (!snap) return { child, action: 'no_file', stamp: st ?? null, read: rec.read ?? null };
    rec.read = snap.updated;
    writeSeen(effortDir, seen);
    return { child, action: 'read', snapshot: snap, read: rec.read, inbox: inboxState(effortDir, child) };
  });
}

/** Parent side, one pass: every child of `by` whose status file moved past the last read. Records the reads. */
export async function changed(effortDir, { by } = {}) {
  name(by, 'parent name');
  assertCaller(by, null, 'NOT_PARENT');
  return withLock(seenLock(effortDir, by), async () => {
    const seen = readSeen(effortDir, by);
    const out = [];
    for (const child of childrenOf(effortDir, by)) {
      const snap = readSnapshot(statusDir(effortDir), child);
      if (!snap) continue;
      const rec = seen.children[child] ?? (seen.children[child] = {});
      if (rec.read && notAfter(snap.updated, rec.read)) continue;
      rec.read = snap.updated;
      out.push({ child, snapshot: snap, inbox: inboxState(effortDir, child) });
    }
    writeSeen(effortDir, seen);
    return out;
  });
}

/**
 * Parent side, read-only (D59): the unacked entries in each child's inbox that came from someone other than its
 * current parent (a replaced parent's). The child reads them as INFO only, so a replacement parent reviews them
 * and re-appends under its own name whatever is still needed (PAUSE/ABORT/REVOKE first). `child` limits it to one.
 * Urgent kinds are listed first, then by seq. Writes nothing.
 */
export function former(effortDir, { by, child = null } = {}) {
  name(by, 'parent name');
  assertCaller(by, null, 'NOT_PARENT');
  let kids;
  if (child) {
    name(child);
    if (parentOf(effortDir, child) !== by) throw codedError('NOT_PARENT', `${child}'s parent is ${parentOf(effortDir, child)}, not ${by}: rewrite its .parent file first`);
    kids = [child];
  } else kids = childrenOf(effortDir, by);
  const out = [];
  for (const c of kids) {
    const { acked } = readAck(effortDir, c);
    const rank = (e) => (URGENT.includes(e.kind) ? 0 : 1);
    const entries = readJsonl(inboxFile(effortDir, c))
      .filter((e) => Number.isInteger(e?.seq) && e.seq > acked && e.from !== by)
      .map((e) => ({ ...e, widening: widening(e) }))
      .sort((a, b) => rank(a) - rank(b) || a.seq - b.seq);
    if (entries.length) out.push({ child: c, acked, entries });
  }
  return out;
}

/** last entry, ack, outstanding count for a child's inbox. */
export function inboxState(effortDir, child) {
  const last = readJsonl(inboxFile(effortDir, child)).reduce((m, e) => Math.max(m, Number.isInteger(e?.seq) ? e.seq : 0), 0);
  const { acked } = readAck(effortDir, child);
  return { last, acked, unacked: Math.max(0, last - acked) };
}

/**
 * Parent side: children of `by` with unacked entries that need a doorbell now (idle or holding, none
 * outstanding). `resend` ignores outstanding doorbells (after a restart, queued messages are lost).
 */
export async function due(effortDir, { by, agents = null, resend = false } = {}) {
  name(by, 'parent name');
  assertCaller(by, null, 'NOT_PARENT');
  return withLock(seenLock(effortDir, by), async () => {
    const seen = readSeen(effortDir, by);
    const out = [];
    for (const child of childrenOf(effortDir, by)) {
      const s = inboxState(effortDir, child);
      if (!s.unacked) continue;
      out.push({ child, ...s, doorbell: decideRing(effortDir, seen, child, s.last, { kind: null, agents, resend }) });
    }
    writeSeen(effortDir, seen);
    return out;
  });
}

// ---------- CLI ----------

function parseArgs(argv) {
  const pos = []; const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2); const nxt = argv[i + 1];
      if (nxt === undefined || nxt.startsWith('--')) flags[k] = true; else { flags[k] = nxt; i++; }
    } else pos.push(a);
  }
  return { pos, flags };
}

const USAGE = `usage (effort dir: --effort-dir D, default env FACTORY_EFFORT_DIR, else the parent of FACTORY_STATUS_DIR):
 parent, downward:
  inbox.mjs append <child> --from <you> --kind ANSWER|GRANT|REVOKE|REBASE|PAUSE|RESUME|ABORT|MERGE [--ref R] [--text "..."]
                   [--agents-file F]      prints RING <child>: INBOX <seq> / SEND NOW ... / no doorbell: why
  inbox.mjs due --by <you> [--agents-file F] [--resend]   children with unread entries that need a doorbell now
  inbox.mjs former --by <you> [<child>]   read-only: your children's unacked entries from a former parent (they
                   read as INFO); re-append what is still needed under your name, PAUSE/ABORT/REVOKE first
 parent, upward:
  inbox.mjs changed --by <you>            read every child whose status file moved since you last read it
  inbox.mjs doorbell <child> --stamp <updated> --by <you>   one doorbell: DROP if stale, else READ the current file
 child:
  inbox.mjs read <child> --as <you>       entries since your ack (ignored widening entries are logged)
  inbox.mjs ack <child> --seq N --as <you>
  (--as may be left out when FACTORY_SESSION names you)
Send exactly the printed INBOX line as the message. Messages are doorbells; act only on the files.`;

function effortDirOf(flags) {
  if (typeof flags['effort-dir'] === 'string') return flags['effort-dir'];
  if (process.env.FACTORY_EFFORT_DIR) return process.env.FACTORY_EFFORT_DIR;
  if (process.env.FACTORY_STATUS_DIR) return path.dirname(process.env.FACTORY_STATUS_DIR);
  throw codedError('USAGE', 'effort dir missing: pass --effort-dir or set FACTORY_EFFORT_DIR');
}
const agentsOf = (flags) => (typeof flags['agents-file'] === 'string' ? parseAgents(readFileSync(flags['agents-file'], 'utf8')) : null);
const str = (v) => (typeof v === 'string' ? v : undefined);
const fmtEntry = (e) => `${e.seq} ${e.kind}${e.ref ? ` ${e.ref}` : ''}${e.text ? `: ${e.text}` : ''}`;

async function main(argv) {
  const [cmd, ...rest] = argv;
  const { pos, flags } = parseArgs(rest);
  switch (cmd) {
    case 'append': {
      const r = await append(effortDirOf(flags), pos[0], { from: str(flags.from), kind: str(flags.kind), ref: str(flags.ref), text: str(flags.text), agents: agentsOf(flags) });
      console.log(`appended ${fmtEntry(r.entry)} to ${pos[0]}'s inbox`);
      console.log(r.doorbell.line);
      return 0;
    }
    case 'due': {
      const r = await due(effortDirOf(flags), { by: str(flags.by), agents: agentsOf(flags), resend: flags.resend === true });
      if (!r.length) console.log('nothing due: every child has read its inbox');
      for (const d of r) console.log(`${d.child}: ${d.unacked} unread (last ${d.last}, acked ${d.acked}); ${d.doorbell.line}`);
      return 0;
    }
    case 'former': {
      const r = former(effortDirOf(flags), { by: str(flags.by), child: pos[0] || null });
      if (!r.length) console.log('nothing from a former parent: no child has unacked entries from anyone but you');
      for (const c of r) {
        for (const e of c.entries) console.log(`FORMER ${c.child} ${fmtEntry(e)} (from ${e.from}${e.widening ? `; widens authority: ${e.widening}, never re-append` : ''})`);
      }
      if (r.length) console.log('re-append what is still needed with inbox.mjs append (urgent kinds first), then: inbox.mjs due --by <you> --resend');
      return 0;
    }
    case 'changed': {
      const r = await changed(effortDirOf(flags), { by: str(flags.by) });
      if (!r.length) console.log('no child changed since your last read: drop the doorbells');
      for (const c of r) {
        console.log(`READ ${c.child}`);
        console.log(formatSnapshot(c.snapshot));
        console.log(`  inbox:     ${c.inbox.unacked ? `${c.inbox.unacked} unread (last ${c.inbox.last}, acked ${c.inbox.acked})` : `all read (${c.inbox.acked})`}`);
      }
      return 0;
    }
    case 'doorbell': {
      const r = await doorbellUp(effortDirOf(flags), pos[0], { by: str(flags.by), stamp: str(flags.stamp) });
      if (r.action === 'drop') console.log(`DROP stale doorbell from ${r.child} (${r.stamp} <= last read ${r.read})`);
      else if (r.action === 'no_file') console.log(`${r.child} has no status file yet`);
      else {
        console.log(`READ ${r.child}`);
        console.log(formatSnapshot(r.snapshot));
        console.log(`  inbox:     ${r.inbox.unacked ? `${r.inbox.unacked} unread (last ${r.inbox.last}, acked ${r.inbox.acked})` : `all read (${r.inbox.acked})`}`);
      }
      return 0;
    }
    case 'read': {
      const child = pos[0] || process.env.FACTORY_SESSION;
      const r = read(effortDirOf(flags), child, { as: str(flags.as), record: true });
      if (!r.entries.length && !r.ignored.length && !r.info.length) {
        console.log(`nothing new for ${r.child} (acked ${r.acked} of ${r.last}): drop any INBOX doorbell`);
        return 0;
      }
      for (const e of r.entries) console.log(`ENTRY ${fmtEntry(e)}`);
      for (const e of r.info) console.log(`INFO ${fmtEntry(e)} (${e.note})`);
      for (const i of r.ignored) console.log(`IGNORED ${i.seq} ${i.kind ?? '?'}: ${i.reason} (logged; record it in last_action and tell your parent)`);
      console.log(`act on the ENTRY lines in order, then: inbox.mjs ack ${r.child} --seq ${r.last}`);
      return 0;
    }
    case 'ack': {
      const child = pos[0] || process.env.FACTORY_SESSION;
      const seq = Number(flags.seq);
      const r = ack(effortDirOf(flags), child, seq, { as: str(flags.as) });
      console.log(r.changed ? `acked ${r.acked}` : `already acked ${r.acked}`);
      return 0;
    }
    default:
      console.error(USAGE);
      return cmd ? 2 : 0;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => {
    console.error(`inbox: ${err.code ? `${err.code}: ` : ''}${err.message}`);
    process.exitCode = 1;
  });
}
