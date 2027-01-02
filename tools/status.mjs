#!/usr/bin/env node
// Status helper: the only writer of <statusDir>/<name>.json and <name>.log.jsonl.
// Validates against schemas/status.schema.json, stamps `updated`, writes atomically,
// and appends exactly one log line per change. See docs/design.md section 11.
// init/update/need also say whether the change needs a doorbell to the parent (section 7.2, D47).
import path from 'node:path';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { atomicWriteJson, appendLine, readJson, readJsonl, codedError } from './lib/fsutil.mjs';
import { validate, loadSchema } from './lib/jsonschema.mjs';
import { signature } from './decisions.mjs';

const SESSION_CATEGORIES = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'N'];
// Repo categories (O-Z, OO-ZZ) are also holdable; K, L and M never are.
const holdable = (c) => SESSION_CATEGORIES.includes(c) || (typeof c === 'string' && /^[O-Z]{1,2}$/.test(c));
const LOG_TEXT_MAX = 500;

// Doorbells (D47): only these states send a message to the parent. Progress states are status-file only.
export const ATTENTION_STATES = Object.freeze(['waiting_decision', 'held_for_owner', 'blocked_env',
  'ready_for_integration', 'escalated', 'failed', 'done', 'stopped_handoff']);
export const PROGRESS_STATES = Object.freeze(['launching', 'planning', 'building', 'checking', 'waiting_resource']);

/**
 * Does the change prev -> next need a doorbell to the parent? Yes when the session enters an attention state
 * (a state change into one), or when a need appears that wasn't in prev (a need is a question for the parent,
 * whatever the state, e.g. a lease request in waiting_resource). Returns { ring, line, reason }; line is the exact
 * message to send: `DOORBELL <state> <updated>` (the receiver reads the file, never the message).
 */
export function doorbell(prev, next) {
  if (!next) return { ring: false, line: 'no doorbell', reason: 'no snapshot' };
  const before = new Set((prev?.needs || []).map((n) => n.id));
  const added = (next.needs || []).filter((n) => !before.has(n.id)).map((n) => n.id);
  const entered = ATTENTION_STATES.includes(next.state) && prev?.state !== next.state;
  if (entered || added.length) {
    const reason = entered ? `entered ${next.state}` : `new need ${added.join(',')}`;
    return { ring: true, line: `DOORBELL ${next.state} ${next.updated}`, reason };
  }
  const why = ATTENTION_STATES.includes(next.state) ? `already ${next.state}, parent was told` : `${next.state} is progress: status file only`;
  return { ring: false, line: `no doorbell (${why})`, reason: why };
}

/** States that wait for an answer. Nobody can read the session itself, so the question has to be in the file. */
export const WAITING_STATES = Object.freeze(['waiting_decision', 'held_for_owner']);

/**
 * Two waits that plain code already reports in full: a worker for the plan gate it asked for, and a coordinator for a yes of the owner's
 * that the tick tells them about (spec, ship, release).
 */
async function alreadyReported(dir, snap) {
  const item = path.dirname(path.resolve(dir)); const items = path.dirname(item);
  if (path.basename(items) !== 'items' || !existsSync(path.join(item, 'item.json'))) return false;
  if (snap.state === 'waiting_decision' && snap.session.role === 'worker') {
    const rs = readJsonl(path.join(item, 'gates.jsonl')).filter((r) => r.gate === 'plan'); const asked = rs.findLastIndex((r) => r.type === 'request');
    return asked >= 0 && rs[asked].by === snap.session.name && !rs.slice(asked).some((r) => r.type === 'decide');
  }
  if (snap.state !== 'held_for_owner' || snap.session.role !== 'coordinator') return false;
  const { ownerWait } = await import('./ship.mjs');
  try { return ownerWait(path.dirname(items), path.basename(item)) !== null; } catch { return false; }
}
async function assertAsks(dir, snap) {
  if (!WAITING_STATES.includes(snap.state) || (snap.needs || []).length || await alreadyReported(dir, snap)) return;
  const held = snap.state === 'held_for_owner';
  throw codedError('NO_QUESTION', `${snap.state} needs the question with it: nobody can read your session. Ask and wait in one command:\n  node "${path.resolve(process.argv[1])}" need ${held ? 'owner_gate' : 'decision'} --name ${snap.session.name} --dir "${dir}" --state ${snap.state} --question "<the question, the options, and your pick>"`);
}

const printWithDoorbell = (prev, next) => {
  console.log(formatSnapshot(next));
  console.log(doorbell(prev, next).line);
};

const snapFile = (dir, name) => path.join(dir, `${checkName(name)}.json`);
const logFile = (dir, name) => path.join(dir, `${checkName(name)}.log.jsonl`);

function checkName(name) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    throw codedError('BAD_NAME', `invalid session name: ${JSON.stringify(name)}`);
  }
  return name;
}

const clip = (s) => (typeof s === 'string' && s.length > LOG_TEXT_MAX ? `${s.slice(0, LOG_TEXT_MAX)}...` : s);

/** Validate a snapshot. Returns { ok, errors }. */
export function validateSnapshot(snap) {
  const r = validate(loadSchema('status'), snap);
  const errors = [...r.errors];
  // Belt and braces for the one rule that must never weaken: no session holds K, L or M.
  const cats = snap?.authority?.categories;
  if (Array.isArray(cats)) {
    for (const c of cats) {
      if (!holdable(c) && !errors.some((e) => e.startsWith('/authority/categories'))) {
        errors.push(`/authority/categories: ${JSON.stringify(c)} can never be held by a session`);
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

function commit(dir, snap, logEntry) {
  const v = validateSnapshot(snap);
  if (!v.ok) throw codedError('INVALID_SNAPSHOT', `invalid snapshot: ${v.errors.join('; ')}`, { errors: v.errors });
  const name = snap.session.name;
  atomicWriteJson(snapFile(dir, name), snap);
  appendLine(logFile(dir, name), logEntry);
  return snap;
}

function snapshotLogEntry(snap, at) {
  const e = { at, kind: 'snapshot', state: snap.state };
  if (snap.last_action != null) e.last_action = clip(snap.last_action);
  if (snap.next_step != null) e.next_step = clip(snap.next_step);
  e.needs = (snap.needs || []).map((n) => n.id);
  return e;
}

/** Stamp, validate, write atomically, append one log line. Throws INVALID_SNAPSHOT (writes nothing). */
export function writeSnapshot(statusDir, snap) {
  const at = new Date().toISOString();
  const next = { ...structuredClone(snap), updated: at };
  return commit(statusDir, next, snapshotLogEntry(next, at));
}

/** Current snapshot or null. */
export function readSnapshot(statusDir, name) {
  return readJson(snapFile(statusDir, name), null);
}

/** Shallow-merge patch into the current snapshot and write it. */
export function updateStatus(statusDir, name, patch = {}) {
  const cur = readSnapshot(statusDir, name);
  if (!cur) throw codedError('NO_SNAPSHOT', `no snapshot for ${name} in ${statusDir}`);
  if (patch.session && patch.session.name && patch.session.name !== name) {
    throw codedError('BAD_NAME', 'a patch cannot rename the session');
  }
  return writeSnapshot(statusDir, { ...cur, ...patch });
}

/** Move an answered need from the snapshot to the log (one line, with answered_by). */
export function answerNeed(statusDir, name, needId, { answer, answered_by } = {}) {
  if (typeof answered_by !== 'string' || !answered_by.trim()) {
    throw codedError('MISSING_ANSWERED_BY', 'answerNeed requires answered_by');
  }
  if (answer === undefined) throw codedError('MISSING_ANSWER', 'answerNeed requires answer');
  const cur = readSnapshot(statusDir, name);
  if (!cur) throw codedError('NO_SNAPSHOT', `no snapshot for ${name} in ${statusDir}`);
  const need = (cur.needs || []).find((n) => n.id === needId);
  if (!need) throw codedError('NO_SUCH_NEED', `no need ${needId} in ${name}`);
  const at = new Date().toISOString();
  const next = { ...cur, needs: cur.needs.filter((n) => n.id !== needId), updated: at };
  return commit(statusDir, next, {
    at, kind: 'need_answered', state: next.state, need, answer, answered_by, answered_at: at,
  });
}

/** Log entries (tolerates a trailing partial line). */
export function readLog(statusDir, name) {
  return readJsonl(logFile(statusDir, name));
}

/** Readable view of a snapshot for the owner. */
export function formatSnapshot(snap, heartbeat = null) {
  if (!snap) return '(no snapshot)';
  const out = [];
  const s = snap.session;
  out.push(`${s.name}  [${s.role}, parent ${s.parent ?? '-'}]  state: ${snap.state}`);
  out.push(`  updated:   ${snap.updated}`);
  if (heartbeat) out.push(`  heartbeat: ${heartbeat.updated} (last tool ${heartbeat.last_tool ?? '-'})`);
  out.push(`  effort:    ${snap.work.effort}${snap.work.item ? ` / ${snap.work.item}` : ''}`);
  out.push(`  authority: ${snap.authority.file} [${snap.authority.categories.join(', ')}]`);
  if (snap.last_action) out.push(`  last:      ${clip(snap.last_action)}`);
  if (snap.next_step) out.push(`  next:      ${clip(snap.next_step)}`);
  for (const n of snap.needs) {
    out.push(`  NEED ${n.id} (${n.kind}): ${n.question}${n.signature ? `  [signature: ${n.signature}, proposed ${n.proposed_category}]` : ''}`);
  }
  for (const l of snap.leases) out.push(`  lease: ${l.resource}${l.granted_at ? ` since ${l.granted_at}` : ''}`);
  if (snap.live_target) out.push(`  live target: ${JSON.stringify(snap.live_target)}`);
  if (snap.gh_writes.length) out.push(`  gh writes: ${snap.gh_writes.length}`);
  return out.join('\n');
}

// ---------- CLI ----------

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const nxt = argv[i + 1];
      if (nxt === undefined || nxt.startsWith('--')) flags[k] = true;
      else { flags[k] = nxt; i++; }
    } else pos.push(a);
  }
  return { pos, flags };
}

const USAGE = `usage:
  status.mjs init --role R --parent P --effort E --authority FILE --categories A,B [--name N] [--dir D]
  status.mjs update [--state S] [--next "..."] [--last "..."] [--patch '{json}'] [--name N] [--dir D]
  status.mjs need <kind> --question "..." [--id ID] [--signature "verb target"] [--proposed-category X]
                  [--state waiting_decision|held_for_owner] [--name N] [--dir D]
  status.mjs answer <name> <needId> --answer "..." --by WHO [--dir D]
  status.mjs show [<name>] [--dir D] [--json]
  status.mjs doorbell-states
  status.mjs validate <file.json>
waiting_decision and held_for_owner are refused without an open need: ask with "need", which can set the state too.
name/dir default to env FACTORY_SESSION / FACTORY_STATUS_DIR.
init/update/need end with one line: "DOORBELL <state> <updated>" (send exactly that to your parent) or
"no doorbell (...)" (send nothing). A doorbell is due on entering ${ATTENTION_STATES.join(', ')}, or on a new need.`;

async function main(argv) {
  const [cmd, ...rest] = argv;
  const { pos, flags } = parseArgs(rest);
  const dir = flags.dir || process.env.FACTORY_STATUS_DIR;
  const needDir = () => {
    if (!dir) throw codedError('USAGE', 'status dir missing: pass --dir or set FACTORY_STATUS_DIR');
    return dir;
  };
  const sessionName = () => {
    const n = flags.name || process.env.FACTORY_SESSION;
    if (!n) throw codedError('USAGE', 'session name missing: pass --name or set FACTORY_SESSION');
    return n;
  };

  switch (cmd) {
    case 'init': {
      const name = sessionName();
      const snap = {
        schema: 1,
        session: { name, role: flags.role, parent: flags.parent === true ? null : flags.parent ?? null },
        work: { effort: flags.effort },
        authority: { file: flags.authority, categories: String(flags.categories || '').split(',').map((c) => c.trim()).filter(Boolean) },
        state: flags.state || 'launching',
        updated: new Date().toISOString(),
        needs: [], leases: [], gh_writes: [], live_target: null,
      };
      for (const k of ['item', 'worktree', 'branch', 'plan']) if (typeof flags[k] === 'string') snap.work[k] = flags[k];
      if (existsSync(snapFile(needDir(), name)) && !flags.force) throw codedError('EXISTS', `${name} already has a snapshot (use update)`);
      await assertAsks(needDir(), snap);
      printWithDoorbell(null, writeSnapshot(needDir(), snap));
      return 0;
    }
    case 'update': {
      const patch = flags.patch ? JSON.parse(flags.patch) : {};
      if (typeof flags.state === 'string') patch.state = flags.state;
      if (typeof flags.next === 'string') patch.next_step = flags.next;
      if (typeof flags.last === 'string') patch.last_action = flags.last;
      const prev = readSnapshot(needDir(), sessionName());
      if (prev && ('state' in patch || 'needs' in patch)) await assertAsks(needDir(), { ...prev, ...patch });
      printWithDoorbell(prev, updateStatus(needDir(), sessionName(), patch));
      return 0;
    }
    case 'need': {
      const name = sessionName();
      const cur = readSnapshot(needDir(), name);
      if (!cur) throw codedError('NO_SNAPSHOT', `no snapshot for ${name}`);
      const need = { id: flags.id || `n${Date.now().toString(36)}`, kind: pos[0], question: flags.question, asked_at: new Date().toISOString() };
      if (typeof flags.signature === 'string') need.signature = signature(flags.signature);
      if (typeof flags['proposed-category'] === 'string') need.proposed_category = flags['proposed-category'];
      if (typeof flags['trying-to'] === 'string') need.trying_to = flags['trying-to'];
      const patch = { needs: [...cur.needs, need] };
      if (typeof flags.state === 'string') patch.state = flags.state;
      else if (need.kind === 'unmapped_action' || need.kind === 'owner_gate') patch.state = 'held_for_owner';
      printWithDoorbell(cur, updateStatus(needDir(), name, patch));
      return 0;
    }
    case 'answer': {
      const [name, needId] = pos;
      answerNeed(needDir(), name, needId, { answer: flags.answer, answered_by: typeof flags.by === 'string' ? flags.by : undefined });
      console.log(formatSnapshot(readSnapshot(needDir(), name)));
      return 0;
    }
    case 'show': {
      const name = pos[0] || sessionName();
      const snap = readSnapshot(needDir(), name);
      if (flags.json) { console.log(JSON.stringify(snap, null, 2)); return snap ? 0 : 1; }
      const hb = readJson(path.join(needDir(), `${name}.heartbeat.json`), null);
      console.log(formatSnapshot(snap, hb));
      return snap ? 0 : 1;
    }
    case 'doorbell-states':
      console.log(`attention (doorbell): ${ATTENTION_STATES.join(' ')}
progress (status file only): ${PROGRESS_STATES.join(' ')}`);
      return 0;
    case 'validate': {
      const r = validateSnapshot(readJson(pos[0]));
      console.log(r.ok ? 'ok' : r.errors.join('\n'));
      return r.ok ? 0 : 1;
    }
    default:
      console.error(USAGE);
      return cmd ? 2 : 0;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (err) {
    console.error(`status: ${err.code ? `${err.code}: ` : ''}${err.message}`);
    process.exitCode = 1;
  }
}
