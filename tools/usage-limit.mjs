#!/usr/bin/env node
// Usage-limit alarm clock (D65-D67; docs/design.md section 13.3). Library and CLI.
//
// When the account hits a usage limit, every session stops. Claude Code prints, e.g.
//   You've hit your session limit · resets 6:30am (UTC)
// and exits with code 1. The watchdog (tools/watchdog.ps1, a scheduled task per effort) finds that text in
// `claude logs <name>` or in the output of its own resume attempt, records a machine-wide HOLD and, at the first
// tick after resets_at + 2 minutes, resumes the effort's orchestrator with the usage-limit restart prompt.
//
//   parseLimit(text, { now, timeZone })  -> null | { kind, resets_at (ISO or null), raw }
//   hold file <FACTORY_HOME>\machine\usage-hold.json, written atomically under a lock:
//     { since, resets_at, source, kind, raw, efforts: [effortDir], woken: [effortDir], tails: { key: hash } }
//   setHold (keeps the latest resets_at), getHold, clearHold, holdActive(now), wakeDue(hold, now), markWoken.
//   survey(...) for the watchdog: scans `claude logs` tails of the effort's sessions that are not busy, and
//   computes the no-message fallback (every working session idle or gone with stale activity).
//
// A limit message stays in a session's log after the effort woke. So a hit's log tail hash is recorded in the
// hold (`tails`) and, when that effort wakes, moved to <FACTORY_HOME>\machine\usage-limit-consumed.json; survey
// ignores a tail whose hash was consumed (no new output since). New output that hits the limit again differs.
//
// Never launches a session: survey only runs `claude logs` (read-only, with a timeout).
import path from 'node:path';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { atomicWriteJson, readJson, sha256, codedError } from './lib/fsutil.mjs';
import { withLock } from './lib/lock.mjs';

export const DEFAULT_HOME = 'C:\\factory-home';
/** The wake waits this long after resets_at (the reset is not always on the dot). */
export const WAKE_DELAY_MS = 2 * 60 * 1000;
/** Fallback: activity older than this counts as stale. */
export const STALE_MS = 20 * 60 * 1000;
/** Lines of `claude logs` output that are parsed (the end of the session's output). */
export const TAIL_LINES = 40;
// Status states (tools/status.mjs). Working: the session should be doing something. Final: it finished.
export const WORKING_STATES = Object.freeze(['launching', 'planning', 'building', 'checking']);
export const FINAL_STATES = Object.freeze(['done', 'ready_for_integration', 'failed', 'stopped_handoff']);

const homeOf = (home) => path.resolve(home || process.env.FACTORY_HOME || DEFAULT_HOME);
export const holdPath = (home) => path.join(homeOf(home), 'machine', 'usage-hold.json');
export const consumedPath = (home) => path.join(homeOf(home), 'machine', 'usage-limit-consumed.json');
const lockPath = (home) => `${holdPath(home)}.lock`;
const normDir = (d) => path.resolve(String(d)).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

// ---------- parsing ----------

/** Remove ANSI/VT escape sequences (CSI, OSC, single-character escapes) and carriage returns. */
export function stripAnsi(text) {
  return String(text ?? '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/[\x1b\x9b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><~]/g, '')
    .replace(/\x1b[@-_]/g, '')
    .replace(/\r(?!\n)/g, '\n')
    .replace(/\r/g, '');
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAY_MS = 24 * 60 * 60 * 1000;

/** Is tz a time zone Intl knows? ('UTC', 'America/Chicago', ...) */
function validZone(tz) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

/** The wall-clock parts of instant ms in zone tz. */
function zoneParts(ms, tz) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
  });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).filter((x) => x.type !== 'literal').map((x) => [x.type, Number(x.value)]));
  return { y: p.year, mo: p.month, d: p.day, h: p.hour % 24, mi: p.minute, s: p.second };
}

/** Offset of zone tz from UTC at instant ms, in ms. */
function zoneOffset(ms, tz) {
  const p = zoneParts(ms, tz);
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
}

/** The UTC instant of wall-clock y-mo-d h:mi in zone tz (two passes for DST edges). */
export function zonedToUtc(y, mo, d, h, mi, tz) {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  let t = guess - zoneOffset(guess, tz);
  t = guess - zoneOffset(t, tz);
  return t;
}

const MONTH_RE = '(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?';
const TIME_RE = '(\\d{1,2})(?:[:.](\\d{2}))?\\s*(a\\.?m\\.?|p\\.?m\\.?)?(?![\\w:])';
// "<month> <day>[,] [at] <time>" or "<time> [on] <month> <day>" or "<time>".
const RESET_RES = [
  new RegExp(`^${MONTH_RE}\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s*(?:at\\s+)?${TIME_RE}`, 'i'),
  new RegExp(`^${TIME_RE}\\s*(?:,|on)?\\s*${MONTH_RE}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`, 'i'),
  new RegExp(`^${TIME_RE}`, 'i'),
];

function resolveTime(rest, { now, timeZone }) {
  let m; let month = null; let day = null; let hh; let mm; let ap;
  if ((m = rest.match(RESET_RES[0]))) { [, month, day, hh, mm, ap] = m; }
  else if ((m = rest.match(RESET_RES[1]))) { [, hh, mm, ap, month, day] = m; }
  else if ((m = rest.match(RESET_RES[2]))) { [, hh, mm, ap] = m; }
  else return null;
  let h = Number(hh); const mi = mm === undefined ? 0 : Number(mm);
  if (mi > 59) return null;
  if (ap) {
    if (h < 1 || h > 12) return null;
    const pm = /^p/i.test(ap);
    h = (h % 12) + (pm ? 12 : 0);
  } else {
    if (mm === undefined) return null; // a bare number is not a time
    if (h > 23) return null;
  }
  // Time zone: the parenthesised one after the time, else the machine's local zone.
  const after = rest.slice(m[0].length);
  const tzm = after.match(/^\s*\(([^)]{1,64})\)/);
  let tz = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (tzm) {
    const raw = tzm[1].trim();
    tz = /^(utc|gmt|z)$/i.test(raw) ? 'UTC' : raw;
    if (!validZone(tz)) return null;
  }
  const nowMs = now.getTime();
  const today = zoneParts(nowMs, tz);
  if (month) {
    const mo = MONTHS.indexOf(month.slice(0, 3).toLowerCase()) + 1;
    const d = Number(day);
    if (!mo || d < 1 || d > 31) return null;
    // The year nearest to now (a "Jan 2" seen on Dec 30 is next year); a dated reset is not moved to "tomorrow".
    const cands = [today.y - 1, today.y, today.y + 1].map((y) => zonedToUtc(y, mo, d, h, mi, tz));
    return cands.reduce((a, b) => (Math.abs(b - nowMs) < Math.abs(a - nowMs) ? b : a));
  }
  // No date: the next occurrence strictly after now (passed today => tomorrow).
  let t = zonedToUtc(today.y, today.mo, today.d, h, mi, tz);
  for (let i = 1; t <= nowMs && i <= 2; i++) {
    const next = new Date(Date.UTC(today.y, today.mo - 1, today.d) + i * DAY_MS);
    t = zonedToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), h, mi, tz);
  }
  return t;
}

// "hit your <kind> limit", "hit the limit", "<kind> limit reached"; the reset follows on the same line or the next.
const HIT_RE = /\b(?:hit\s+(?:your|the)\s+(?:([a-z0-9][a-z0-9-]*)\s+)?limit|(?:([a-z0-9][a-z0-9-]*)\s+)?limit\s+(?:reached|exceeded))\b/gi;
const NOT_KINDS = new Set(['your', 'the', 'a', 'claude', 'ai', 'rate']);

/**
 * Find the LAST usage-limit message in text. Returns null when there is none, else { kind, resets_at, raw }:
 * kind is the word before "limit" ('session', 'weekly', ...; 'usage' when none), resets_at an ISO string or null
 * when the reset time can't be read (the caller falls back), raw the message line without escapes.
 * opts.now: when the message was seen (default: now); opts.timeZone: the zone for a time without one (default:
 * the machine's).
 */
export function parseLimit(text, { now = new Date(), timeZone } = {}) {
  const clean = stripAnsi(text);
  const nowDate = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(nowDate.getTime())) throw codedError('BAD_NOW', `not a time: ${now}`);
  let last = null;
  for (const m of clean.matchAll(HIT_RE)) last = m;
  if (!last) return null;
  let kind = (last[1] || last[2] || '').toLowerCase();
  if (!kind || NOT_KINDS.has(kind)) kind = 'usage';
  const lineStart = clean.lastIndexOf('\n', last.index) + 1;
  const afterHit = clean.slice(last.index + last[0].length, last.index + last[0].length + 240);
  const lineEnd = clean.indexOf('\n', last.index + last[0].length);
  const raw = clean.slice(lineStart, lineEnd === -1 ? undefined : lineEnd).trim().replace(/\s+/g, ' ');
  let resetsAt = null;
  // The old form "usage limit reached|<epoch seconds>".
  const epoch = afterHit.match(/^\s*\|\s*(\d{10})\b/);
  if (epoch) resetsAt = Number(epoch[1]) * 1000;
  else {
    // Any separator (·, -, |, ...; also a "·" mangled by a console code page): up to 8 non-word characters.
    const r = afterHit.replace(/\s+/g, ' ').match(/^[^A-Za-z0-9]{0,8}(?:(?:it|your\s+limit)\s+)?(?:resets?|will\s+reset)\s+(?:at\s+|on\s+)?(.*)$/i);
    if (r) resetsAt = resolveTime(r[1], { now: nowDate, timeZone });
  }
  return { kind, resets_at: resetsAt == null ? null : new Date(resetsAt).toISOString(), raw };
}

/** The last n non-empty lines of text, escapes stripped. */
export function tailOf(text, n = TAIL_LINES) {
  return stripAnsi(text).split('\n').map((l) => l.trimEnd()).filter((l) => l.trim()).slice(-n).join('\n');
}

// ---------- the hold ----------

/** The current hold, or null. */
export function getHold({ home } = {}) {
  try { return readJson(holdPath(home), null); } catch { return null; }
}

/** A hold is active while its reset time is unknown or still ahead. */
export function holdActive(now = new Date(), { home, hold } = {}) {
  const h = hold === undefined ? getHold({ home }) : hold;
  if (!h) return false;
  if (h.resets_at == null) return true;
  return new Date(now).getTime() < Date.parse(h.resets_at);
}

/** Is it time to wake: resets_at known and now at or past resets_at + 2 minutes. */
export function wakeDue(hold, now = new Date()) {
  if (!hold || hold.resets_at == null) return false;
  return new Date(now).getTime() >= Date.parse(hold.resets_at) + WAKE_DELAY_MS;
}

const later = (a, b) => {
  if (a == null) return b ?? null;
  if (b == null) return a;
  return Date.parse(b) > Date.parse(a) ? b : a;
};

/**
 * Record (or extend) the hold. Several limits: the latest resets_at is kept (a known time beats an unknown one).
 * effort: the effort folder this hold stops (added to `efforts`, removed from `woken`: it is held again).
 * tail: { session, hash } of the log tail the message was found in (consumed when the effort wakes).
 * Returns { hold, created } (created: there was no hold before; the watchdog toasts once).
 */
export async function setHold({ home, resets_at = null, source = 'unknown', kind = 'usage', raw = '', effort, tail, now = new Date(), replaceResetsAt = false } = {}) {
  if (resets_at != null && Number.isNaN(Date.parse(resets_at))) throw codedError('BAD_TIME', `resets_at is not a time: ${resets_at}`);
  const at = new Date(now).toISOString();
  return withLock(lockPath(home), async () => {
    const prev = getHold({ home });
    const efforts = new Set(prev?.efforts || []);
    let woken = new Set(prev?.woken || []);
    const tails = { ...(prev?.tails || {}) };
    if (effort) {
      const e = path.resolve(effort);
      efforts.add(e);
      woken = new Set([...woken].filter((w) => normDir(w) !== normDir(e)));
      if (tail?.session && tail?.hash) tails[`${e}|${tail.session}`] = tail.hash;
    }
    const iso = resets_at == null ? null : new Date(resets_at).toISOString();
    const prevR = prev?.resets_at ?? null;
    const resets = replaceResetsAt ? iso : later(prevR, iso);
    // The message that set the kept reset time describes the hold.
    const takeNew = !prev || replaceResetsAt || (iso != null && resets === iso && iso !== prevR);
    const hold = {
      since: prev?.since || at,
      resets_at: resets,
      source: takeNew ? source : prev.source,
      kind: takeNew ? kind : prev.kind,
      raw: takeNew ? raw : prev.raw,
      efforts: [...efforts],
      woken: [...woken],
      tails,
      updated: at,
    };
    atomicWriteJson(holdPath(home), hold);
    return { hold, created: !prev };
  });
}

function consume(home, tails) {
  if (!tails || !Object.keys(tails).length) return;
  const file = consumedPath(home);
  let cur = {};
  try { cur = readJson(file, {}) || {}; } catch { cur = {}; }
  atomicWriteJson(file, { ...cur, ...tails });
}

/** Remove the hold (its recorded log tails become consumed). Returns the hold removed, or null. */
export async function clearHold({ home } = {}) {
  return withLock(lockPath(home), async () => {
    const prev = getHold({ home });
    if (!prev) return null;
    consume(home, prev.tails);
    const { rmSync } = await import('node:fs');
    rmSync(holdPath(home), { force: true });
    return prev;
  });
}

/**
 * The effort woke (its orchestrator was resumed, or it is running again): its log tails become consumed and it is
 * marked woken; once every held effort woke, the hold is removed. lifted: the limit is known to be over (a probe
 * resume worked), so an unknown resets_at becomes now - 2 min and the other held efforts wake at their next tick.
 * Returns { hold (null when removed), cleared }.
 */
export async function markWoken({ home, effort, now = new Date(), lifted = false } = {}) {
  const e = path.resolve(effort);
  return withLock(lockPath(home), async () => {
    const prev = getHold({ home });
    if (!prev) return { hold: null, cleared: false };
    const mine = Object.fromEntries(Object.entries(prev.tails || {}).filter(([k]) => normDir(k.split('|')[0]) === normDir(e)));
    consume(home, mine);
    const tails = Object.fromEntries(Object.entries(prev.tails || {}).filter(([k]) => !(k in mine)));
    const woken = new Set(prev.woken || []); woken.add(e);
    const efforts = new Set(prev.efforts || []); efforts.add(e);
    const left = [...efforts].filter((x) => ![...woken].some((w) => normDir(w) === normDir(x)));
    if (!left.length) {
      consume(home, tails);
      const { rmSync } = await import('node:fs');
      rmSync(holdPath(home), { force: true });
      return { hold: null, cleared: true };
    }
    const nowMs = new Date(now).getTime();
    const hold = {
      ...prev,
      resets_at: lifted && (prev.resets_at == null || Date.parse(prev.resets_at) > nowMs) ? new Date(nowMs - WAKE_DELAY_MS).toISOString() : prev.resets_at,
      efforts: [...efforts], woken: [...woken], tails, updated: new Date(nowMs).toISOString(),
    };
    atomicWriteJson(holdPath(home), hold);
    return { hold, cleared: false };
  });
}

/** Is this effort held and not yet woken? */
export function heldEffort(hold, effort) {
  if (!hold) return false;
  const e = normDir(effort);
  return (hold.efforts || []).some((x) => normDir(x) === e) && !(hold.woken || []).some((x) => normDir(x) === e);
}

// ---------- the watchdog's survey ----------

function parseAgentsText(text) {
  let raw;
  const t = String(text ?? '').trim();
  if (!t) return [];
  try { raw = JSON.parse(t); } catch { raw = []; for (const l of t.split(/\r?\n/)) { try { raw.push(JSON.parse(l)); } catch { /* skip */ } } }
  if (raw && !Array.isArray(raw)) raw = raw.agents ?? raw.sessions ?? raw.data ?? raw.items ?? [raw];
  if (!Array.isArray(raw)) return [];
  const lower = (v) => (typeof v === 'string' ? v.toLowerCase() : null);
  return raw.filter((a) => a && typeof a === 'object').map((a) => ({
    name: a.name ?? a.sessionName ?? a.session_name ?? null,
    id: a.id ?? a.sessionId ?? a.session_id ?? null,
    status: lower(a.status), state: lower(a.state),
  }));
}

/** busy | idle | blocked | gone for a session name (newest-listed id match wins when given). */
function liveness(agents, name, id) {
  const hit = agents.filter((a) => (id && a.id && (String(a.id).startsWith(id) || id.startsWith(String(a.id)))) || a.name === name);
  if (!hit.length) return 'gone';
  const order = { busy: 0, blocked: 1, idle: 2, gone: 3 };
  const of = (a) => (a.status === 'waiting' || a.state === 'blocked' ? 'blocked' : a.status === 'busy' ? 'busy' : a.status === 'idle' ? 'idle' : 'gone');
  return hit.map(of).sort((x, y) => order[x] - order[y])[0];
}

const stampOf = (v) => { const t = Date.parse(v); return Number.isNaN(t) ? null : t; };

/** Default log reader: `claude logs <name>` with a timeout (read-only). */
export function claudeLogs(name, { timeoutMs = 30000 } = {}) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return '';
  const r = spawnSync(`claude logs ${name}`, { encoding: 'utf8', windowsHide: true, shell: true, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  return `${r.stdout || ''}\n${r.stderr || ''}`;
}

/**
 * One watchdog look at an effort. Sessions: the orchestrator plus every status file in <effortDir>\status.
 * For each session that is not busy, the tail of `claude logs <name>` is parsed; a tail whose hash was consumed
 * (that limit already woke this effort) is ignored. Fallback ("stalled"): nobody busy, at least one session in a
 * working state, and every working session and the orchestrator idle or gone with no activity (heartbeat, status
 * `updated`, the orchestrator's state.md) for staleMs.
 * Returns { limit: { kind, resets_at, raw, session, hash } | null, hits, stalled, sessions }.
 */
export function survey({ effortDir, orchestrator, orchestratorId, agents = [], home, now = new Date(), staleMs = STALE_MS, readLogs = claudeLogs } = {}) {
  const nowMs = new Date(now).getTime();
  const statusDir = path.join(effortDir, 'status');
  const names = new Set();
  if (existsSync(statusDir)) {
    for (const f of readdirSync(statusDir)) {
      if (f.endsWith('.json') && !f.endsWith('.heartbeat.json')) names.add(f.slice(0, -'.json'.length));
    }
  }
  names.delete(orchestrator);
  let consumed = {};
  try { consumed = readJson(consumedPath(home), {}) || {}; } catch { consumed = {}; }
  const effortKey = path.resolve(effortDir);
  const sessions = [];
  for (const name of [orchestrator, ...[...names].sort()].filter(Boolean)) {
    const isOrch = name === orchestrator;
    let st = null; let hb = null;
    try { st = readJson(path.join(statusDir, `${name}.json`), null); } catch { st = null; }
    try { hb = readJson(path.join(statusDir, `${name}.heartbeat.json`), null); } catch { hb = null; }
    const stamps = [stampOf(hb?.updated), stampOf(st?.updated)];
    if (isOrch) { try { stamps.push(statSync(path.join(effortDir, 'state.md')).mtimeMs); } catch { /* none */ } }
    const known = stamps.filter((x) => x != null);
    const lastActivity = known.length ? Math.max(...known) : null;
    sessions.push({
      name, orchestrator: isOrch, live: liveness(agents, name, isOrch ? orchestratorId : null),
      state: st?.state ?? null, last_activity: lastActivity == null ? null : new Date(lastActivity).toISOString(),
      stale: lastActivity == null || nowMs - lastActivity > staleMs,
    });
  }
  const hits = [];
  for (const s of sessions) {
    if (s.live === 'busy') continue;
    if (!s.orchestrator && FINAL_STATES.includes(s.state)) continue;
    let out = '';
    try { out = readLogs(s.name) || ''; } catch { out = ''; }
    const tail = tailOf(out);
    if (!tail) continue;
    const found = parseLimit(tail, { now: new Date(nowMs) });
    if (!found) continue;
    const hash = sha256(tail);
    const ignored = consumed[`${effortKey}|${s.name}`] === hash;
    hits.push({ ...found, session: s.name, hash, ignored });
  }
  const fresh = hits.filter((h) => !h.ignored);
  // The latest reset among fresh hits; a known time beats an unknown one.
  const limit = fresh.reduce((a, h) => (!a ? h : (later(a.resets_at, h.resets_at) === h.resets_at && h.resets_at !== a.resets_at ? h : a)), null);
  const working = sessions.filter((s) => !s.orchestrator && WORKING_STATES.includes(s.state));
  const watched = sessions.filter((s) => s.orchestrator || WORKING_STATES.includes(s.state));
  const stalled = working.length > 0 && !sessions.some((s) => s.live === 'busy')
    && watched.every((s) => s.live !== 'busy' && s.stale);
  return { limit, hits, stalled, sessions };
}

// ---------- CLI ----------

function parseArgs(argv) {
  const pos = []; const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const nxt = argv[i + 1];
      if (nxt === undefined || nxt.startsWith('--')) flags[a.slice(2)] = true;
      else { flags[a.slice(2)] = nxt; i++; }
    } else pos.push(a);
  }
  return { pos, flags };
}

const readText = (f) => readFileSync(f, 'utf8').replace(/^\uFEFF/, '');
async function readStdin() {
  if (process.stdin.isTTY) return '';
  let data = '';
  process.stdin.setEncoding('utf8');
  for await (const c of process.stdin) data += c;
  return data;
}

const USAGE = `usage (prints JSON):
  usage-limit.mjs parse [--file F | --text T] [--now ISO] [--tz Zone]      (else stdin)
      the last usage-limit message in the text: null or { kind, resets_at, raw }
      [--hold-effort D --source S [--replace] [--home H]]: also hold when found; prints { limit, held }
  usage-limit.mjs hold [--home H] [--now ISO]
      { hold, active, wake_due }
  usage-limit.mjs hold set --source S [--resets-at ISO|null] [--kind K] [--raw T] [--effort D]
      [--session N --hash H] [--replace] [--home H]
  usage-limit.mjs hold woken --effort D [--lifted] [--home H]
  usage-limit.mjs hold clear [--home H]
  usage-limit.mjs survey --effort-dir D --orchestrator N [--orchestrator-id I] [--agents-file F] [--home H] [--now ISO]
      [--stale-min 20] [--hold-on-limit [--upgrade-only]] [--hold-on-stall]
      runs \`claude logs\` (read-only) for every session that isn't busy; prints the survey plus { held }`;

async function main(argv) {
  const { pos, flags } = parseArgs(argv);
  const str = (k) => (typeof flags[k] === 'string' ? flags[k] : undefined);
  const now = str('now') ? new Date(str('now')) : new Date();
  const home = str('home');
  const print = (v) => console.log(JSON.stringify(v, null, 2));
  const cmd = pos[0];
  if (cmd === 'parse') {
    const text = str('file') ? readText(str('file')) : str('text') ?? await readStdin();
    const limit = parseLimit(text, { now, timeZone: str('tz') });
    if (!str('hold-effort')) { print(limit); return 0; }
    // The watchdog's own resume output: hold right here, so the message text never passes through arguments.
    const held = limit ? await setHold({
      home, now, effort: str('hold-effort'), source: str('source') || 'resume', kind: limit.kind, raw: limit.raw,
      resets_at: limit.resets_at, replaceResetsAt: flags.replace === true,
    }) : null;
    print({ limit, held });
    return 0;
  }
  if (cmd === 'hold') {
    const sub = pos[1] || 'show';
    if (sub === 'show' || sub === 'get') {
      const hold = getHold({ home });
      print({ hold, active: holdActive(now, { hold }), wake_due: wakeDue(hold, now), held_effort: str('effort') ? heldEffort(hold, str('effort')) : undefined });
      return 0;
    }
    if (sub === 'set') {
      const r = str('resets-at');
      const res = await setHold({
        home, now, source: str('source') || 'cli', kind: str('kind') || 'usage', raw: str('raw') || '',
        resets_at: !r || r === 'null' ? null : r, effort: str('effort'),
        tail: str('session') && str('hash') ? { session: str('session'), hash: str('hash') } : undefined,
        replaceResetsAt: flags.replace === true,
      });
      print(res);
      return 0;
    }
    if (sub === 'woken') {
      if (!str('effort')) { console.error(USAGE); return 2; }
      print(await markWoken({ home, effort: str('effort'), now, lifted: flags.lifted === true }));
      return 0;
    }
    if (sub === 'clear') { print({ cleared: await clearHold({ home }) }); return 0; }
    console.error(USAGE); return 2;
  }
  if (cmd === 'survey') {
    if (!str('effort-dir') || !str('orchestrator')) { console.error(USAGE); return 2; }
    const agents = str('agents-file') && existsSync(str('agents-file')) ? parseAgentsText(readText(str('agents-file'))) : [];
    const staleMs = str('stale-min') ? Number(str('stale-min')) * 60000 : STALE_MS;
    const effortDir = str('effort-dir');
    const s = survey({ effortDir, orchestrator: str('orchestrator'), orchestratorId: str('orchestrator-id'), agents, home, now, staleMs });
    // --hold-on-limit: a fresh limit message holds (with its reset time); --hold-on-stall: else, a stalled effort
    // holds with an unknown reset time. --upgrade-only: hold only when the message carries a reset time.
    let held = null;
    if (s.limit && flags['hold-on-limit'] === true && !(flags['upgrade-only'] === true && !s.limit.resets_at)) {
      held = await setHold({
        home, now, effort: effortDir, source: `logs:${s.limit.session}`, kind: s.limit.kind, raw: s.limit.raw,
        resets_at: s.limit.resets_at, tail: { session: s.limit.session, hash: s.limit.hash },
      });
    } else if (!s.limit && s.stalled && flags['hold-on-stall'] === true) {
      held = await setHold({ home, now, effort: effortDir, source: 'stall', kind: 'usage', raw: 'no limit message; every working session idle with stale activity', resets_at: null });
    }
    print({ ...s, held });
    return 0;
  }
  console.error(USAGE);
  return cmd ? 2 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => {
    console.error(`usage-limit: ${err.code ? `${err.code}: ` : ''}${err.message}`);
    process.exitCode = 1;
  });
}
