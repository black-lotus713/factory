#!/usr/bin/env node
// Adopt a working repo for the factory (the tune-categories step).
// 1. Scan the repo (tools/scan.mjs). 2. Draft bindings, resources, patrick_only, checks.
// 3. Ask everything not settled, as one batch, until each answer is clear (decisions.resolve:
//    looked up first, so nothing is asked twice). 4. Record every answer, write the next
//    profile version only if it changed, and return a readable diff.
// K, L and M answers always go to patrick_only, never to bindings; deny answers go to `denied`.
// Env values are never written anywhere (the scanner reads env NAMES only).
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve as resolveDecision, lookup, signature } from './decisions.mjs';
import { loadProfile, writeProfileVersion, PATRICK_ONLY } from './profile.mjs';
import { scanRepo } from './scan.mjs';

export { scanRepo };

const SECTIONS = ['bindings', 'patrick_only', 'denied'];
const HEAVY_RESOURCE = { id: 'heavy', kind: 'counted', slots: 2, description: 'machine-wide heavy check slots' };

// ---------- answers ----------

/** An `ask` callback answering from an answers object: first matching entry, replies consumed in order. */
export function askFromAnswers(answers) {
  const entries = Array.isArray(answers?.replies) ? answers.replies : [];
  const queues = new Map(); // signature -> remaining replies of the entry it matched
  return async ({ signature: sig, question, text }) => {
    if (!queues.has(sig)) {
      const hay = `${sig} ${question ?? text ?? ''}`.toLowerCase();
      const hit = entries.find((e) => typeof e?.match === 'string' && hay.includes(e.match.toLowerCase()));
      queues.set(sig, hit && Array.isArray(hit.replies) ? [...hit.replies] : []);
    }
    const q = queues.get(sig);
    return q.length ? q.shift() : null;
  };
}

// ---------- profile building ----------

const sigOf = (e) => signature({ verb: e.verb, target: e.target });

function upsert(list, entry, key) {
  const i = list.findIndex((x) => key(x) === key(entry));
  if (i >= 0) list[i] = entry;
  else list.push(entry);
}

/** Put an action entry into one section, removing the same signature from the others. */
function place(profile, section, entry) {
  const s = sigOf(entry);
  for (const sec of SECTIONS) {
    if (sec === section || !profile[sec]) continue;
    profile[sec] = profile[sec].filter((x) => sigOf(x) !== s);
  }
  profile[section] ||= [];
  upsert(profile[section], entry, sigOf);
}

/** Profile entries implied by one recorded decision for a scanned question. */
export function entriesFor(q, d) {
  const out = { section: null, entry: null, resource: null, check: null };
  const base = { verb: q.verb, target: q.target };
  if (PATRICK_ONLY.includes(d.category)) {
    // K, L, M: Patrick only whatever the answer says. Never a binding.
    out.section = 'patrick_only';
    out.entry = { ...base, category: d.category, reason: `${d.answer === 'deny' ? 'denied for sessions' : 'Patrick only'}: ${[].concat(d.scope).join('; ')}`, decision: d.signature };
    return out;
  }
  if (d.answer === 'deny') {
    out.section = 'denied';
    out.entry = { ...base, category: d.category, scope: d.scope, decision: d.signature };
    return out;
  }
  out.section = 'bindings';
  out.entry = { ...base, category: d.category, scope: d.scope, decision: d.signature };
  if (d.duration === 'effort' && d.effort) out.entry.effort = d.effort;
  if (q.meta?.resource && d.category === 'E') {
    const kind = d.kind === 'counted' || d.kind === 'exclusive' ? d.kind : (q.proposed?.kind || 'exclusive');
    const r = { id: q.meta.resource.id, kind };
    if (kind === 'counted') r.slots = Number.isInteger(d.slots) && d.slots > 0 ? d.slots : 2;
    if (q.meta.resource.description) r.description = q.meta.resource.description;
    out.resource = r;
    out.entry.lease = r.id;
  }
  if (q.meta?.check) {
    const heavy = d.category === 'E';
    out.check = { name: q.meta.check.name, command: q.meta.check.command, heavy };
    if (heavy) {
      out.resource = { ...HEAVY_RESOURCE };
      out.entry.lease = HEAVY_RESOURCE.id;
    }
  }
  return out;
}

/** Next profile: current profile + settled facts + decisions for the scanned questions. */
export function buildProfile(current, scan, decided) {
  const p = current ? structuredClone(current) : {};
  delete p.version;
  p.schema = 1;
  p.repo = p.repo || scan.repo;
  for (const k of ['bindings', 'resources', 'patrick_only', 'checks']) p[k] = Array.isArray(p[k]) ? p[k] : [];

  // Settled by base text: K/M always win; local A scripts only fill gaps (never override a decision).
  for (const e of scan.settled.patrick_only) place(p, 'patrick_only', { ...e });
  for (const e of scan.settled.bindings) {
    const s = sigOf(e);
    if (SECTIONS.some((sec) => (p[sec] || []).some((x) => sigOf(x) === s))) continue;
    p.bindings.push({ ...e });
  }
  for (const { q, d } of decided) {
    const r = entriesFor(q, d);
    if (r.resource) upsert(p.resources, r.resource, (x) => x.id);
    place(p, r.section, r.entry);
    if (r.check) upsert(p.checks, r.check, (x) => x.name);
    else if (q.meta?.check) p.checks = p.checks.filter((c) => c.name !== q.meta.check.name);
  }
  if (Array.isArray(p.denied) && !p.denied.length) delete p.denied;
  // Key order as the contract lists it, so files read the same way every time.
  const ordered = {};
  for (const k of ['schema', 'repo', 'bindings', 'resources', 'patrick_only', 'checks', 'role_grants', 'denied']) {
    if (p[k] !== undefined) ordered[k] = p[k];
  }
  return ordered;
}

const canon = (p) => {
  if (!p) return null;
  const { version, ...rest } = p;
  return JSON.stringify(rest);
};

function describe(section, e) {
  const scope = (s) => [].concat(s).join('; ');
  switch (section) {
    case 'bindings': return `${e.category} ${e.verb} ${e.target} (scope: ${scope(e.scope)}${e.lease ? `; lease ${e.lease}` : ''}${e.effort ? `; effort ${e.effort} only` : ''})`;
    case 'patrick_only': return `${e.category} ${e.verb} ${e.target}${e.reason ? ` (${e.reason})` : ''}`;
    case 'denied': return `${e.category} ${e.verb} ${e.target} (scope: ${scope(e.scope)})`;
    case 'resources': return `${e.id}: ${e.kind}${e.slots ? ` x${e.slots}` : ''}${e.description ? ` (${e.description})` : ''}`;
    case 'checks': return `${e.name}: ${e.command}${e.heavy ? ' [heavy]' : ''}`;
    default: return JSON.stringify(e);
  }
}

/** Readable diff between two profiles, per section ("+ added", "- removed"). */
export function diffProfiles(before, after, { from = null, to = null } = {}) {
  const out = [`profile ${from ? `v${from}` : '(none)'} -> ${to ? `v${to}` : '(unchanged)'} for ${after?.repo ?? before?.repo ?? '?'}`];
  let changes = 0;
  for (const sec of ['bindings', 'resources', 'patrick_only', 'checks', 'denied']) {
    const a = (before?.[sec] || []).map((e) => describe(sec, e));
    const b = (after?.[sec] || []).map((e) => describe(sec, e));
    const removed = a.filter((x) => !b.includes(x));
    const added = b.filter((x) => !a.includes(x));
    if (!removed.length && !added.length) continue;
    out.push(`${sec}:`);
    for (const x of removed) out.push(`  - ${x}`);
    for (const x of added) out.push(`  + ${x}`);
    changes += removed.length + added.length;
  }
  if (JSON.stringify(before?.role_grants ?? null) !== JSON.stringify(after?.role_grants ?? null)) {
    out.push(`role_grants: ${JSON.stringify(before?.role_grants ?? null)} -> ${JSON.stringify(after?.role_grants ?? null)}`);
    changes++;
  }
  if (!changes) out.push('(no changes)');
  return out.join('\n');
}

// ---------- adopt ----------

function loadAnswers({ answersFile, answers }) {
  if (answers) return answers;
  if (answersFile) return JSON.parse(readFileSync(answersFile, 'utf8').replace(/^﻿/, ''));
  return null;
}

/** Questions from the scan that have no recorded decision yet (what Patrick will be asked). */
export function pendingQuestions(repoDir, { effort } = {}) {
  const scan = scanRepo(repoDir);
  return { scan, pending: scan.questions.filter((q) => !lookup(repoDir, q.signature, { effort })) };
}

export async function adopt(repoDir, opts = {}) {
  repoDir = path.resolve(repoDir);
  const { effort = null } = opts;
  const cur = loadProfile(repoDir); // throws VERSION_EDITED if a version was edited
  const scan = scanRepo(repoDir);
  const answers = loadAnswers(opts);
  const answered_by = opts.answered_by || answers?.answered_by;
  const baseAsk = typeof opts.ask === 'function' ? opts.ask : askFromAnswers(answers || { replies: [] });
  const nextVersion = (cur?.version ?? 0) + 1;

  const asked = [];
  const followups = [];
  const unanswered = [];
  const problems = [];
  const decided = [];

  for (const q of scan.questions) {
    let first = true;
    const ask = async (req) => {
      if (first) { asked.push({ signature: q.signature, text: q.text, proposed: q.proposed, source: q.source }); first = false; }
      if (req.kind === 'followup') followups.push({ signature: q.signature, missing: [...req.missing], text: req.text });
      return baseAsk(req);
    };
    try {
      const r = await resolveDecision(repoDir, { signature: q.signature, question: q.text, proposed: q.proposed }, {
        ask, effort, answered_by, profile_version: nextVersion,
      });
      decided.push({ q, d: r.entry });
    } catch (err) {
      if (!['NO_ANSWER', 'UNCLEAR_ANSWER', 'MISSING_EFFORT', 'MISSING_ANSWERED_BY'].includes(err.code)) throw err;
      unanswered.push(q.signature);
      problems.push({ signature: q.signature, code: err.code, missing: err.missing || [], message: err.message });
    }
  }

  const base = { questions: asked, followups, unanswered, problems, scan };
  if (unanswered.length) {
    return { ...base, status: 'incomplete', version: cur?.version ?? null, path: cur?.path ?? null, changed: false, diff: '' };
  }

  const next = buildProfile(cur?.profile, scan, decided);
  if (cur && canon(cur.profile) === canon(next)) {
    return {
      ...base, status: 'complete', version: cur.version, path: cur.path, changed: false,
      diff: diffProfiles(cur.profile, next, { from: cur.version, to: null }),
    };
  }
  const w = writeProfileVersion(repoDir, next);
  return {
    ...base, status: 'complete', version: w.version, path: w.path, changed: true,
    diff: diffProfiles(cur?.profile, next, { from: cur?.version ?? null, to: w.version }),
  };
}

// ---------- CLI ----------

function parseArgs(argv) {
  const pos = [];
  const flags = {};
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

const USAGE = `usage:
  adopt.mjs <repo>                                  scan and print the question batch (nothing written)
  adopt.mjs scan <repo>                             scan as JSON (questions carry "decided": true/false)
  adopt.mjs apply <repo> [--answers <file>] [--answered-by WHO] [--effort E]
                                                    resolve the batch from an answers file, record the answers,
                                                    write the next profile version if it changed, print the diff

answers file: { "answered_by": "patrick", "replies": [ { "match": "<substring of signature or question>",
                "replies": [ {"answer":"allow|deny","category":"A".."N","scope":"...","duration":"permanent|effort"}, ...follow-ups ] } ] }`;

function printBatch(repo) {
  const { scan, pending } = pendingQuestions(repo);
  console.log(`Repo: ${path.resolve(repo)} (${scan.repo})`);
  console.log(`Settled by the base categories (not asked): ${scan.settled.patrick_only.length} Patrick-only entries`
    + ` (env var names: ${scan.settled.env_var_names.join(', ') || 'none'}), ${scan.settled.bindings.length} local A scripts`
    + ` (${scan.settled.scripts.local.join(', ') || 'none'}).`);
  if (!pending.length) {
    console.log('\nNothing to ask: every question has a recorded decision.');
    console.log(`Write/refresh the profile with: node tools/adopt.mjs apply "${repo}"`);
    return 0;
  }
  console.log(`\nQuestions for Patrick (${pending.length}, one batch). Each needs allow/deny, category, scope and duration:\n`);
  pending.forEach((q, i) => {
    console.log(`${i + 1}. [${q.signature}] ${q.text}`);
    console.log(`   proposed: ${JSON.stringify(q.proposed)}`);
  });
  console.log(`\nNext: run the tune-categories skill (skills/tune-categories/SKILL.md). It asks Patrick this batch until`
    + ` every answer is clear, writes an answers file, then runs:\n  node tools/adopt.mjs apply "${repo}" --answers <answers.json>`);
  return 0;
}

async function main(argv) {
  const [first, ...rest] = argv;
  if (!first || first === '--help' || first === '-h') { console.error(USAGE); return first ? 0 : 2; }
  if (first === 'scan') {
    const { pos } = parseArgs(rest);
    if (!pos[0]) { console.error(USAGE); return 2; }
    const scan = scanRepo(pos[0]);
    scan.questions = scan.questions.map((q) => ({ ...q, decided: !!lookup(pos[0], q.signature) }));
    console.log(JSON.stringify(scan, null, 2));
    return 0;
  }
  if (first === 'apply') {
    const { pos, flags } = parseArgs(rest);
    if (!pos[0]) { console.error(USAGE); return 2; }
    const res = await adopt(pos[0], {
      answersFile: typeof flags.answers === 'string' ? flags.answers : undefined,
      answers: typeof flags.answers === 'string' ? undefined : { replies: [] },
      answered_by: typeof flags['answered-by'] === 'string' ? flags['answered-by'] : undefined,
      effort: typeof flags.effort === 'string' ? flags.effort : null,
    });
    if (flags.json) {
      const { scan, ...rest2 } = res;
      console.log(JSON.stringify(rest2, null, 2));
      return res.status === 'complete' ? 0 : 1;
    }
    for (const f of res.followups) console.log(`follow-up asked for [${f.signature}]: missing ${f.missing.join(', ')}`);
    if (res.status !== 'complete') {
      console.log(`incomplete: no profile written. Still unanswered or unclear:`);
      for (const p of res.problems) console.log(`  - [${p.signature}] ${p.code}${p.missing.length ? ` (missing: ${p.missing.join(', ')})` : ''}`);
      return 1;
    }
    console.log(res.changed ? `wrote ${res.path}` : `profile unchanged (v${res.version})`);
    console.log(res.diff);
    return 0;
  }
  return printBatch(first);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => {
    console.error(`adopt: ${err.code ? `${err.code}: ` : ''}${err.message}`);
    process.exitCode = 1;
  });
}
