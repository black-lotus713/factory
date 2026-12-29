#!/usr/bin/env node
// Machine-wide lease ledger: <FACTORY_HOME>/machine/leases.json (+ leases.log.jsonl).
// One ledger per machine, shared by every effort and repo (SPEC.md "Machine-wide leases";
// mechanics from design.md §12). Every read-modify-write happens under a cross-process lock
// and the ledger is replaced atomically.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEFAULT_HOME } from './lib/fsutil.mjs';
import { withLock, writeJsonAtomic, readFileRetry, appendRetry } from './lib/lock.mjs';

export { DEFAULT_HOME };
export const BLOCKED_LIMIT_MS = 15 * 60 * 1000;
/** Start-time reads on reconcile (D60): attempts, and the wait before each retry (doubled each time). */
export const START_TIME_ATTEMPTS = 3;
export const START_TIME_BACKOFF_MS = 250;
/** Hard timeout of one start-time read (spawnSync), so a hung PowerShell can't stall reconcile (D61). */
export const START_TIME_READ_TIMEOUT_MS = 5000;
const DEAD_STATUSES = new Set(['stopped', 'exited', 'killed', 'dead', 'failed', 'terminated', 'completed']);

/** Defaults for well-known resources (design.md §12.2/§12.3). Explicit declarations win. */
export const RESOURCE_DEFAULTS = {
  heavy: { kind: 'counted', slots: 2, max_hold_minutes: 60 },
  'e2e-stack': { kind: 'exclusive', slots: 1, max_hold_minutes: 90 },
};

export function factoryHome(home) {
  return home || process.env.FACTORY_HOME || DEFAULT_HOME;
}

function paths(home) {
  const dir = path.join(factoryHome(home), 'machine');
  return {
    dir,
    ledger: path.join(dir, 'leases.json'),
    log: path.join(dir, 'leases.log.jsonl'),
    lock: path.join(dir, 'leases.lock'),
  };
}

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function emptyLedger() {
  return { version: 1, resources: {} };
}

async function loadLedger(p) {
  const text = await readFileRetry(p.ledger);
  if (text == null || text.trim() === '') return emptyLedger();
  const ledger = JSON.parse(text);
  if (!ledger.resources || typeof ledger.resources !== 'object') ledger.resources = {};
  return ledger;
}

/** Run fn(ledger, log) under the lock; persist the ledger and log entries if fn says so. */
async function mutate(home, fn) {
  const p = paths(home);
  fs.mkdirSync(p.dir, { recursive: true });
  return withLock(p.lock, async () => {
    const ledger = await loadLedger(p);
    const entries = [];
    const ctx = { changed: false, log: (e) => entries.push(e) };
    const result = await fn(ledger, ctx);
    if (ctx.changed) {
      ledger.updated_at = new Date().toISOString();
      await writeJsonAtomic(p.ledger, ledger);
    }
    if (entries.length) await appendRetry(p.log, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
    return result;
  });
}

function iso(ms) {
  return new Date(ms).toISOString();
}

/** Queue order: integrator first, then longer dependency chain (higher number), then oldest. */
function queueRank(a, b) {
  const ai = a.priority === 'integrator' ? 1 : 0;
  const bi = b.priority === 'integrator' ? 1 : 0;
  if (ai !== bi) return bi - ai;
  const an = typeof a.priority === 'number' ? a.priority : 0;
  const bn = typeof b.priority === 'number' ? b.priority : 0;
  if (an !== bn) return bn - an;
  return String(a.requested_at).localeCompare(String(b.requested_at));
}

/** Fill free slots from the queue; returns the promoted holders. */
function promote(id, res, ctx, nowMs) {
  const granted = [];
  res.queue.sort(queueRank);
  while (res.holders.length < res.slots && res.queue.length) {
    const q = res.queue.shift();
    const h = { ...q, granted_at: iso(nowMs) };
    res.holders.push(h);
    granted.push({ resource: id, ...h });
    ctx.log({ at: iso(nowMs), kind: 'grant', resource: id, session: h.session, effort: h.effort, repo: h.repo, from: 'queue' });
    ctx.changed = true;
  }
  return granted;
}

function normalizeDeclaration(resource, { kind, slots, max_hold_minutes: maxHold }) {
  const def = RESOURCE_DEFAULTS[resource] || {};
  const k = kind ?? def.kind;
  if (k !== 'exclusive' && k !== 'counted') throw fail('BAD_REQUEST', `resource ${resource}: kind must be 'exclusive' or 'counted'`);
  let s;
  if (k === 'exclusive') {
    if (slots != null && slots !== 1) throw fail('BAD_REQUEST', `resource ${resource}: exclusive leases have 1 slot`);
    s = 1;
  } else {
    s = slots ?? (def.kind === 'counted' ? def.slots : undefined);
    if (!Number.isInteger(s) || s < 1) throw fail('BAD_REQUEST', `resource ${resource}: counted leases need integer slots >= 1`);
  }
  return { kind: k, slots: s, max_hold_minutes: maxHold ?? def.max_hold_minutes ?? null };
}

/**
 * Request a lease. Grants if there is capacity, otherwise queues. Idempotent per
 * (resource, session). The first declaration fixes kind/slots; a mismatch throws RESOURCE_CONFLICT.
 */
export async function request(home, opts = {}) {
  const { resource, kind, slots, holder, priority, max_hold_minutes, startTimeOf = processStartTime } = opts;
  if (!resource || typeof resource !== 'string') throw fail('BAD_REQUEST', 'resource is required');
  if (!holder || !holder.session) throw fail('BAD_REQUEST', 'holder.session is required');
  // A holder that is a process, not a claude agent (adopt apply, the dry run's setup, install), records its pid:
  // reconcile then judges it by that process, not by the agents list (D44).
  const pid = holder.pid == null ? null : Number(holder.pid);
  if (pid != null && (!Number.isInteger(pid) || pid < 1)) throw fail('BAD_REQUEST', `holder.pid must be a positive integer, got ${holder.pid}`);
  // ...and the process's start time with it (D56), so a reused pid is told apart from the holder. Read before the
  // lock (it may spawn PowerShell); not readable => not recorded (reconcile then judges by the pid alone).
  let pidStarted = null;
  if (pid != null) {
    pidStarted = holder.pid_started ?? null;
    if (pidStarted == null) { try { pidStarted = startTimeOf(pid); } catch { pidStarted = null; } }
  }
  return mutate(home, (ledger, ctx) => {
    const nowMs = Date.now();
    let res = ledger.resources[resource];
    if (res) {
      if ((kind != null && kind !== res.kind) || (slots != null && slots !== res.slots)) {
        throw fail('RESOURCE_CONFLICT',
          `resource ${resource} is declared ${res.kind}/${res.slots}; request said ${kind ?? res.kind}/${slots ?? res.slots}`);
      }
    } else {
      const decl = normalizeDeclaration(resource, { kind, slots, max_hold_minutes });
      res = { ...decl, declared_at: iso(nowMs), declared_by: holder.session, holders: [], queue: [] };
      ledger.resources[resource] = res;
      ctx.changed = true;
    }

    const held = res.holders.find((h) => h.session === holder.session);
    if (held) return { status: 'granted', lease: { resource, ...held } };
    const queued = res.queue.find((q) => q.session === holder.session);
    if (queued) {
      // Capacity may have freed without a promotion (e.g. hand-edited ledger); promote now.
      const granted = promote(resource, res, ctx, nowMs);
      const g = granted.find((x) => x.session === holder.session);
      if (g) return { status: 'granted', lease: g };
      return { status: 'queued', position: res.queue.indexOf(queued) + 1, lease: { resource, ...queued } };
    }

    const entry = {
      session: holder.session,
      effort: holder.effort ?? null,
      repo: holder.repo ?? null,
      requested_at: iso(nowMs),
      ...(priority != null ? { priority } : {}),
      ...(pid != null ? { pid } : {}),
      ...(pid != null && pidStarted ? { pid_started: pidStarted } : {}),
    };
    ctx.changed = true;
    const base = { at: iso(nowMs), resource, session: entry.session, effort: entry.effort, repo: entry.repo };
    ctx.log({ ...base, kind: 'request', lease_kind: res.kind, slots: res.slots, ...(priority != null ? { priority } : {}) });
    if (res.holders.length < res.slots && res.queue.length === 0) {
      const h = { ...entry, granted_at: iso(nowMs) };
      res.holders.push(h);
      ctx.log({ ...base, kind: 'grant' });
      return { status: 'granted', lease: { resource, ...h } };
    }
    res.queue.push(entry);
    res.queue.sort(queueRank);
    ctx.log({ ...base, kind: 'queue', position: res.queue.indexOf(entry) + 1 });
    // A queue with free capacity (only possible if it was left over) drains in rank order.
    const granted = promote(resource, res, ctx, nowMs);
    const g = granted.find((x) => x.session === entry.session);
    if (g) return { status: 'granted', lease: g };
    return { status: 'queued', position: res.queue.indexOf(entry) + 1, lease: { resource, ...entry } };
  });
}

/** Release a held lease (or withdraw a queued request) and promote the queue. */
export async function release(home, { resource, session } = {}) {
  if (!resource || !session) throw fail('BAD_REQUEST', 'resource and session are required');
  return mutate(home, (ledger, ctx) => {
    const nowMs = Date.now();
    const res = ledger.resources[resource];
    if (!res) return { released: false, dequeued: false, granted: [] };
    const hi = res.holders.findIndex((h) => h.session === session);
    const qi = res.queue.findIndex((q) => q.session === session);
    let released = false;
    let dequeued = false;
    if (hi >= 0) {
      const [h] = res.holders.splice(hi, 1);
      ctx.log({ at: iso(nowMs), kind: 'release', resource, session, effort: h.effort });
      released = true;
      ctx.changed = true;
    }
    if (qi >= 0) {
      const [q] = res.queue.splice(res.queue.findIndex((x) => x.session === session), 1);
      ctx.log({ at: iso(nowMs), kind: 'dequeue', resource, session, effort: q.effort, reason: 'withdrawn by release' });
      dequeued = true;
      ctx.changed = true;
    }
    const granted = promote(resource, res, ctx, nowMs);
    return { released, dequeued, granted };
  });
}

function revokeIn(id, res, session, reason, by, ctx, nowMs) {
  const hi = res.holders.findIndex((h) => h.session === session);
  const qi = res.queue.findIndex((q) => q.session === session);
  if (hi < 0 && qi < 0) return null;
  const entry = hi >= 0 ? res.holders.splice(hi, 1)[0] : res.queue.splice(qi, 1)[0];
  ctx.log({
    at: iso(nowMs), kind: 'revoke', resource: id, session, effort: entry.effort, repo: entry.repo,
    reason, by, was: hi >= 0 ? 'holder' : 'queued',
  });
  ctx.changed = true;
  return { resource: id, session, effort: entry.effort, reason, was: hi >= 0 ? 'holder' : 'queued' };
}

/** Revoke a lease (or queued request) with a logged reason; promotes the queue. */
export async function revoke(home, { resource, session, reason, by } = {}) {
  if (!resource || !session) throw fail('BAD_REQUEST', 'resource and session are required');
  if (!reason || typeof reason !== 'string') throw fail('BAD_REQUEST', 'reason is required');
  return mutate(home, (ledger, ctx) => {
    const nowMs = Date.now();
    const res = ledger.resources[resource];
    if (!res) return { revoked: false, granted: [] };
    const r = revokeIn(resource, res, session, reason, by ?? 'manual', ctx, nowMs);
    const granted = promote(resource, res, ctx, nowMs);
    return { revoked: !!r, ...(r || {}), granted };
  });
}

/** Is the process alive? signal 0 only checks (EPERM: it exists, owned by someone else). */
export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/**
 * When the process with this pid started, as an ISO string (ms precision), or null if it can't be read (no such
 * process, access denied, timeout after START_TIME_READ_TIMEOUT_MS). Windows: one PowerShell Get-Process call (about a second; used only on lease
 * requests that carry a pid and on reconcile of such entries); elsewhere `ps -o lstart=`. Both reads of one
 * process come from the same source, so an exact comparison is safe.
 */
export function processStartTime(pid) {
  if (!Number.isInteger(pid) || pid < 1) return null;
  let r;
  if (process.platform === 'win32') {
    r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`],
    { encoding: 'utf8', windowsHide: true, timeout: START_TIME_READ_TIMEOUT_MS });
  } else {
    r = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: START_TIME_READ_TIMEOUT_MS, env: { ...process.env, LC_ALL: 'C' } });
  }
  if (r.error || r.status !== 0) return null;
  const text = String(r.stdout || '').trim();
  if (!text) return null;
  // .NET's 'o' has 7 fractional digits; keep milliseconds so Date parses it the same way every time.
  const ms = Date.parse(text.replace(/(\.\d{3})\d+/, '$1'));
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Read a live pid's start time, retrying (D60): a PowerShell hiccup must not look like a different process.
 * Returns { started } (an ISO string), { exited: true } (the pid died between attempts) or { started: null }
 * (alive but still unreadable after every attempt).
 */
async function readStartTime(pid, { isAlive, startTimeOf, attempts, backoffMs }) {
  for (let i = 0; i < attempts; i++) {
    if (i > 0) {
      await sleep(backoffMs * 2 ** (i - 1));
      if (!isAlive(pid)) return { exited: true };
    }
    let t = null;
    try { t = startTimeOf(pid); } catch { t = null; }
    if (t != null) return { started: t };
  }
  return { started: null };
}

/**
 * Verdict on a process holder (recorded pid): { revoke: reason }, { unconfirmed: reason } or null if it's alive. It is
 * live exactly while its process is: the agents list doesn't know it. With a recorded start time (D56) the process
 * must also be the same one: a different start time (the pid was reused) is stale. A start time that can't be read
 * (after retries) while the pid is alive is unconfirmed: the entry stays and is reported, never revoked (D60). Without
 * a recorded start time (older entries, or unreadable at request) the pid alone decides, as before. Slow (it may spawn
 * PowerShell and retry): reconcile runs it outside the ledger lock (D61).
 */
async function pidVerdict(entry, read) {
  if (!read.isAlive(entry.pid)) return { revoke: `holder process ${entry.pid} has exited` };
  if (!entry.pid_started) return null;
  const r = await readStartTime(entry.pid, read);
  if (r.exited) return { revoke: `holder process ${entry.pid} has exited` };
  if (r.started == null) {
    return { unconfirmed: `holder process ${entry.pid} is alive but its start time can't be read after ${read.attempts} attempts (recorded ${entry.pid_started}); left held, not confirmed` };
  }
  if (r.started !== entry.pid_started) return { revoke: `pid ${entry.pid} was reused (process started ${r.started}, holder started ${entry.pid_started})` };
  return null;
}

/** Fields that identify one pid entry: a verdict read from a snapshot applies only while they are all unchanged (D61). */
function sameEntry(a, b) {
  return a.session === b.session && a.pid === b.pid && (a.pid_started ?? null) === (b.pid_started ?? null)
    && (a.granted_at ?? null) === (b.granted_at ?? null);
}

/**
 * Why an agent session is stale: { revoke: reason } or null if it's alive. Mutates entry.blocked_since. Runs under
 * the lock (cheap: the agents list is already read).
 */
function agentStaleReason(entry, agent, nowMs, ctx) {
  if (!agent) return { revoke: 'no agent session with this name' };
  if (DEAD_STATUSES.has(agent.status)) return { revoke: `agent status is ${agent.status}` };
  if (agent.state === 'blocked') {
    if (entry.blocked_since == null) {
      entry.blocked_since = nowMs;
      ctx.changed = true;
    } else if (nowMs - entry.blocked_since > BLOCKED_LIMIT_MS) {
      return { revoke: `blocked for ${Math.round((nowMs - entry.blocked_since) / 60000)} minutes` };
    }
  } else if (entry.blocked_since != null) {
    delete entry.blocked_since;
    ctx.changed = true;
  }
  return null;
}

/**
 * Compare the ledger with live agents. Stale holders and queued requests are revoked (logged)
 * and queues promoted. Holders past max_hold_minutes are reported as overdue, never revoked. Process entries whose
 * pid is alive but whose recorded start time can't be read are reported as unconfirmed (logged), never revoked (D60).
 * Process entries are judged from a snapshot of the ledger, outside the lock (D61): the lock is then taken and a
 * verdict applied only to an entry still there with the same session, pid, pid_started and granted_at; a pid entry
 * changed or added in between is skipped this round (left as it is, not reported).
 * isAlive/startTimeOf/startTimeAttempts/startTimeBackoffMs are injectable (tests and checks; the CLI uses the defaults).
 */
export async function reconcile(home, {
  agents = [], now, isAlive = pidAlive, startTimeOf = processStartTime,
  startTimeAttempts = START_TIME_ATTEMPTS, startTimeBackoffMs = START_TIME_BACKOFF_MS,
} = {}) {
  const read = { isAlive, startTimeOf, attempts: Math.max(1, startTimeAttempts), backoffMs: Math.max(0, startTimeBackoffMs) };
  const nowMs = now ?? Date.now();
  const byName = new Map();
  for (const a of agents) if (a && a.name) byName.set(a.name, a);
  // Phase 1, no lock: judge every process entry of a snapshot (PowerShell reads and D60 retries happen here).
  const verdicts = new Map();
  const keyOf = (id, was, session) => JSON.stringify([id, was, session]);
  const snapshot = await readLedger(home);
  for (const [id, res] of Object.entries(snapshot.resources)) {
    for (const [was, list] of [['holder', res.holders || []], ['queued', res.queue || []]]) {
      for (const entry of list) {
        if (!Number.isInteger(entry.pid)) continue;
        verdicts.set(keyOf(id, was, entry.session), { entry, verdict: await pidVerdict(entry, read) });
      }
    }
  }
  // Phase 2, under the lock: apply verdicts to unchanged entries; agent entries are judged here.
  return mutate(home, async (ledger, ctx) => {
    const revoked = [];
    const granted = [];
    const overdue = [];
    const unconfirmed = [];
    for (const [id, res] of Object.entries(ledger.resources)) {
      for (const list of [res.holders, res.queue]) {
        const was = list === res.holders ? 'holder' : 'queued';
        for (const entry of [...list]) {
          let verdict;
          if (Number.isInteger(entry.pid)) {
            const v = verdicts.get(keyOf(id, was, entry.session));
            if (!v || !sameEntry(v.entry, entry)) continue; // changed since the snapshot: next round
            verdict = v.verdict;
          } else {
            verdict = agentStaleReason(entry, byName.get(entry.session), nowMs, ctx);
          }
          if (verdict?.revoke) {
            const r = revokeIn(id, res, entry.session, verdict.revoke, 'reconcile', ctx, nowMs);
            if (r) revoked.push(r);
          } else if (verdict?.unconfirmed) {
            const u = { resource: id, session: entry.session, effort: entry.effort, repo: entry.repo, pid: entry.pid, pid_started: entry.pid_started, reason: verdict.unconfirmed, was };
            unconfirmed.push(u);
            ctx.log({ at: iso(nowMs), kind: 'unconfirmed', by: 'reconcile', ...u });
          }
        }
      }
      granted.push(...promote(id, res, ctx, nowMs));
      if (res.max_hold_minutes) {
        for (const h of res.holders) {
          const heldMs = nowMs - Date.parse(h.granted_at);
          if (heldMs > res.max_hold_minutes * 60000) {
            overdue.push({ resource: id, session: h.session, effort: h.effort, held_minutes: Math.floor(heldMs / 60000), max_hold_minutes: res.max_hold_minutes });
          }
        }
      }
    }
    return { revoked, granted, overdue, unconfirmed };
  });
}

export async function readLedger(home) {
  return loadLedger(paths(home));
}

export async function readLedgerLog(home) {
  const text = await readFileRetry(paths(home).log);
  if (!text) return [];
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* skip a torn line */ }
  }
  return out;
}

/** Tolerant normalizer for `claude agents --json --all` output (array, {agents|sessions|data}, or JSONL). */
export function parseAgents(jsonText) {
  if (jsonText == null) return [];
  let raw;
  const text = String(jsonText).trim();
  if (!text) return [];
  try {
    raw = JSON.parse(text);
  } catch {
    raw = [];
    for (const line of text.split(/\r?\n/)) {
      try { raw.push(JSON.parse(line)); } catch { /* skip non-JSON lines */ }
    }
  }
  if (raw && !Array.isArray(raw)) raw = raw.agents ?? raw.sessions ?? raw.data ?? raw.items ?? [raw];
  if (!Array.isArray(raw)) return [];
  const lower = (v) => (typeof v === 'string' ? v.toLowerCase() : v ?? null);
  return raw
    .filter((a) => a && typeof a === 'object')
    .map((a) => ({
      name: a.name ?? a.session ?? a.session_name ?? a.sessionName ?? a.title ?? null,
      status: lower(a.status ?? a.lifecycle ?? null),
      state: lower(a.state ?? a.activity ?? null),
      id: a.id ?? a.session_id ?? a.sessionId ?? a.agent_id ?? a.agentId ?? null,
    }))
    .filter((a) => a.name);
}

// ---------------------------------------------------------------- CLI

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) out[a.slice(2, eq)] = a.slice(eq + 1);
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) out[a.slice(2)] = argv[++i];
      else out[a.slice(2)] = true;
    } else out._.push(a);
  }
  return out;
}

const USAGE = `usage: node tools/leases.mjs <command> [--home DIR]
  request   --resource R --session S [--kind exclusive|counted] [--slots N] [--effort E] [--repo R]
            [--priority integrator|N] [--max-hold MIN] [--pid P]
            (--pid: the holder is that process, not a claude agent; reconcile checks the process instead. Its
            start time is recorded with it (pid_started) and must still match on reconcile: a reused pid is stale;
            alive but unreadable after ${START_TIME_ATTEMPTS} attempts => listed under "unconfirmed", left held)
  release   --resource R --session S
  revoke    --resource R --session S --reason TEXT [--by WHO]
  reconcile [--agents-file FILE | --agents-json TEXT] [--now MS]   (default: runs claude agents --json --all)
            output: { revoked, granted, overdue, unconfirmed }
  show
FACTORY_HOME defaults to ${DEFAULT_HOME}. Output is JSON.`;

function loadAgentsForCli(args) {
  if (args['agents-json']) return parseAgents(args['agents-json']);
  if (args['agents-file']) return parseAgents(fs.readFileSync(args['agents-file'], 'utf8'));
  const r = spawnSync('claude', ['agents', '--json', '--all'], {
    encoding: 'utf8', shell: process.platform === 'win32', windowsHide: true, timeout: 60000,
  });
  if (r.error || r.status !== 0) {
    throw fail('AGENTS_UNAVAILABLE', `claude agents --json --all failed: ${r.error?.message || r.stderr || r.status}`);
  }
  return parseAgents(r.stdout);
}

async function main(argv) {
  const args = parseArgs(argv);
  const cmd = args._[0];
  const home = typeof args.home === 'string' ? args.home : undefined;
  const num = (v) => (v == null || v === true ? undefined : Number(v));
  let out;
  switch (cmd) {
    case 'request': {
      const pr = args.priority;
      out = await request(home, {
        resource: args.resource,
        kind: args.kind,
        slots: num(args.slots),
        max_hold_minutes: num(args['max-hold']),
        priority: pr == null ? undefined : (/^\d+$/.test(pr) ? Number(pr) : pr),
        holder: { session: args.session, effort: args.effort, repo: args.repo, pid: num(args.pid) },
      });
      break;
    }
    case 'release':
      out = await release(home, { resource: args.resource, session: args.session });
      break;
    case 'revoke':
      out = await revoke(home, { resource: args.resource, session: args.session, reason: args.reason, by: args.by ?? 'cli' });
      break;
    case 'reconcile':
      out = await reconcile(home, { agents: loadAgentsForCli(args), now: num(args.now) });
      break;
    case 'show':
      out = await readLedger(home);
      break;
    default:
      process.stderr.write(USAGE + '\n');
      return cmd && cmd !== 'help' && cmd !== '--help' ? 2 : 0;
  }
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (err) => {
      process.stderr.write(JSON.stringify({ error: err.code || 'ERROR', message: err.message }) + '\n');
      process.exitCode = 1;
    },
  );
}
