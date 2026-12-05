#!/usr/bin/env node
// Adopt a working repo for the factory (the tune-categories step).
// 1. Scan the repo (tools/scan.mjs). 2. Draft bindings, resources, patrick_only, checks.
// 3. Ask everything not settled, as one batch, until each answer is clear (decisions.resolve:
//    looked up first, so nothing is asked twice). 4. Record every answer, write the next
//    profile version only if it changed, and return a readable diff.
// Settled entries (scan.settled: K/M patrick_only, local A scripts, the default browser-test A binding, D73,
// whose entries cite `decision: "D73 (Patrick 2026-12-05)"`, D74) are never asked; they fill gaps only, so re-running apply on an older profile adds a newly
// settled entry as a new version.
// K, L and M answers always go to patrick_only, never to bindings; deny answers go to `denied`.
// Env values are never written anywhere (the scanner reads env NAMES only).
// Repo categories: an answer may define one (`new_category`, Patrick only); it is added to the profile's
// `categories`. adopt never invents one; an answer naming an undeclared, undefined category is unclear.
// Where (CLI): `apply` works in the factory worktree of branch factory/adopt (factory/<effort> with --effort),
// created from the gate by tools/factory-commit.mjs, and commits .factory there; the main checkout is untouched.
// Before writing it takes the exclusive lease factory-config:<repo> (and brings the branch up to date with the gate);
// it releases it when done, pushed or not. Not obtainable => refused, nothing written (D34).
import path from 'node:path';
import { readFileSync, existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve as resolveDecision, lookup, signature } from './decisions.mjs';
import { loadProfile, writeProfileVersion, PATRICK_ONLY, ALL_CATEGORIES, repoCategoryIds } from './profile.mjs';
import { ensureWorktree, commitFactory, factoryWorktreePath, acquireConfigLease, releaseConfigLease } from './factory-commit.mjs';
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
  // Repo categories Patrick defined in these answers (never invented here).
  for (const { d } of decided) {
    const nc = d.new_category;
    if (!nc || nc.id !== d.category || repoCategoryIds(p).includes(nc.id)) continue;
    p.categories = [...(p.categories || []), { id: nc.id, name: nc.name, description: nc.description, decision: d.signature, created_at: d.answered_at }];
  }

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
  for (const k of ['schema', 'repo', 'categories', 'bindings', 'resources', 'patrick_only', 'checks', 'role_grants', 'denied']) {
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
    case 'categories': return `${e.id}: ${e.name} (${e.description})`;
    default: return JSON.stringify(e);
  }
}

/** Readable diff between two profiles, per section ("+ added", "- removed"). */
export function diffProfiles(before, after, { from = null, to = null } = {}) {
  const out = [`profile ${from ? `v${from}` : '(none)'} -> ${to ? `v${to}` : '(unchanged)'} for ${after?.repo ?? before?.repo ?? '?'}`];
  let changes = 0;
  for (const sec of ['categories', 'bindings', 'resources', 'patrick_only', 'checks', 'denied']) {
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
  if (opts.repoName) { scan.repo = opts.repoName; scan.settled.repo = opts.repoName; }
  const answers = loadAnswers(opts);
  const answered_by = opts.answered_by || answers?.answered_by;
  const baseAsk = typeof opts.ask === 'function' ? opts.ask : askFromAnswers(answers || { replies: [] });
  const nextVersion = (cur?.version ?? 0) + 1;

  const asked = [];
  const followups = [];
  const unanswered = [];
  const problems = [];
  const decided = [];
  const known = repoCategoryIds(cur?.profile); // repo categories declared so far (grows as Patrick defines new ones)

  for (const q of scan.questions) {
    let first = true;
    const ask = async (req) => {
      if (first) { asked.push({ signature: q.signature, text: q.text, proposed: q.proposed, source: q.source }); first = false; }
      if (req.kind === 'followup') followups.push({ signature: q.signature, missing: [...req.missing], text: req.text });
      return baseAsk(req);
    };
    try {
      const r = await resolveDecision(repoDir, { signature: q.signature, question: q.text, proposed: q.proposed }, {
        ask, effort, answered_by, profile_version: nextVersion, categories: [...known],
      });
      const d = r.entry;
      if (d.new_category && d.new_category.id === d.category && !known.includes(d.category)) known.push(d.category);
      if (!ALL_CATEGORIES.includes(d.category) && !known.includes(d.category)) {
        throw Object.assign(new Error(`recorded answer names category ${d.category}, which the profile does not declare`), { code: 'UNKNOWN_CATEGORY', missing: ['category'] });
      }
      decided.push({ q, d });
    } catch (err) {
      if (!['NO_ANSWER', 'UNCLEAR_ANSWER', 'MISSING_EFFORT', 'MISSING_ANSWERED_BY', 'NOT_PATRICK', 'UNKNOWN_CATEGORY'].includes(err.code)) throw err;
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
  adopt.mjs apply <repo> [--answers <file>] [--answered-by WHO] [--effort E] [--base gate] [--push] [--remote origin]
                  [--holder S] [--home FACTORY_HOME]
                                                    holds the lease factory-config:<repo> while it writes and commits
                                                    (holder: --holder, FACTORY_SESSION, else adopt-apply-<pid>);
                                                    in the factory worktree of factory/adopt (factory/E with --effort;
                                                    created from --base, default gate): resolve the batch from an
                                                    answers file, record the answers, write the next profile version
                                                    if it changed, print the diff, and commit .factory there with
                                                    tools/factory-commit.mjs (--push: push that branch). Never main.

answers file: { "answered_by": "patrick", "replies": [ { "match": "<substring of signature or question>",
                "replies": [ {"answer":"allow|deny","category":"A".."N","scope":"...","duration":"permanent|effort"}, ...follow-ups ] } ] }
  A reply may define a repo category (Patrick only; id O-Z, then OO-ZZ, never K/L/M):
  {"answer":"allow","category":"O","scope":"...","duration":"permanent","new_category":{"id":"O","name":"...","description":"..."}}`;

/** Where adopt reads .factory for read-only commands: the factory worktree if it exists, else the repo. */
function factoryRoot(repo, name) {
  const wt = factoryWorktreePath(repo, name);
  return existsSync(wt) ? wt : repo;
}

function printBatch(repo) {
  const { scan, pending } = pendingQuestions(factoryRoot(repo, 'adopt'));
  console.log(`Repo: ${path.resolve(repo)} (${scan.repo})`);
  console.log(`Settled by the base categories (not asked): ${scan.settled.patrick_only.length} Patrick-only entries`
    + ` (env var names: ${scan.settled.env_var_names.join(', ') || 'none'}), ${scan.settled.scripts.local.length} local A scripts`
    + ` (${scan.settled.scripts.local.join(', ') || 'none'}), and the default A binding browser-test 127.0.0.1 / localhost`
    + ' (headless checks of the own app on loopback, tools/browser-check.mjs; each entry cites the decision of Patrick'
    + ' D73 (2026-12-05), no decisions line; opt out per repo only by his growth answer, a deny; D74).');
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
    const root = factoryRoot(pos[0], 'adopt');
    const scan = scanRepo(root);
    scan.questions = scan.questions.map((q) => ({ ...q, decided: !!lookup(root, q.signature) }));
    console.log(JSON.stringify(scan, null, 2));
    return 0;
  }
  if (first === 'apply') {
    const { pos, flags } = parseArgs(rest);
    if (!pos[0]) { console.error(USAGE); return 2; }
    const say = flags.json ? console.error : console.log;
    const str = (k) => (typeof flags[k] === 'string' ? flags[k] : undefined);
    const effort = str('effort') || null;
    const name = effort || 'adopt';
    const remote = str('remote') || 'origin';
    const base = str('base') || 'gate';
    const home = str('home');
    const wt = ensureWorktree(pos[0], { name, base, remote, home });
    say(`factory worktree: ${wt.worktree} (branch ${wt.branch}${wt.created ? ', created' : ''})`);
    const holder = str('holder') || process.env.FACTORY_SESSION || `adopt-apply-${process.pid}`;
    // Fail closed: no lease (busy, pending factory merge, rebase conflict) => nothing written.
    // Held for this run only: record the pid so reconcile sees a live process, not a missing agent (D44).
    const lock = await acquireConfigLease(wt.worktree, { holder, home, base, remote, pid: process.pid });
    say(`lease ${lock.resource} held by ${lock.holder}; sync with ${base}: ${lock.sync.action}`);
    let res;
    let c;
    try {
      res = await adopt(wt.worktree, {
        answersFile: str('answers'),
        answers: str('answers') ? undefined : { replies: [] },
        answered_by: str('answered-by'),
        effort,
        repoName: path.basename(path.resolve(pos[0])),
      });
      // Recorded answers are committed even when the batch is incomplete: they are Patrick's.
      c = await commitFactory(wt.worktree, {
        message: `factory: ${name}: ${res.changed ? `profile v${res.version}` : 'decisions'} (${res.status})`,
        push: flags.push === true, remote, base, holder, home,
      });
    } finally {
      // One process writes and commits: release whether it pushed or not (an unpushed factory branch still
      // blocks the next lock elsewhere until it is merged into the gate).
      await releaseConfigLease(wt.worktree, { holder, home });
    }
    say(c.committed ? `committed ${c.commit.slice(0, 7)} on ${c.branch}: ${c.files.join(', ')}` : `nothing to commit on ${c.branch}`);
    if (c.pushed) say(`pushed ${c.pushed.refspec} to ${c.pushed.remote}`);
    say(`The integrator may merge ${c.branch} into the gate; it reaches main only by Patrick's main merge.`);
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
