#!/usr/bin/env node
// Decisions file: <repo>/.factory/decisions.jsonl, one clear answer from the owner per line.
// The orchestrator looks a signature up here before asking, so nothing is asked twice.
// A clear answer has all four parts: allow/deny, category, scope, duration.
// The category is a base letter A-N, or a repo category (O-Z, then OO-ZZ) that the repo profile declares or
// that the answer itself defines with `new_category: { id, name, description }` (the owner only; never K/L/M).
import path from 'node:path';
import { readFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { appendLine, readJsonl, codedError, sha256, retrySharing } from './lib/fsutil.mjs';
import { validate, loadSchema } from './lib/jsonschema.mjs';

export const CATEGORIES = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N'];
/** Repo category ids: one or two letters from O to Z (O..Z, then OO..ZZ). Never a base letter, never K/L/M. */
export const REPO_CATEGORY_RE = /^[O-Z]{1,2}$/;
export const isRepoCategoryId = (id) => typeof id === 'string' && REPO_CATEGORY_RE.test(id);
/** Only the owner creates a repo category: an answer carrying new_category must be answered_by one of these. */
export const OWNER_ANSWERERS = ['owner', 'owner-direct'];
/** Files written before v2 name the owner `patrick`; they are read as `owner` and never rewritten (D75). */
const V1_NAMES = { patrick: 'owner', 'patrick-direct': 'owner-direct' };
const fromV1 = (e) => (e && V1_NAMES[e.answered_by] ? { ...e, answered_by: V1_NAMES[e.answered_by] } : e);
const PARTS = ['answer', 'category', 'scope', 'duration'];

const PART_TEXT = {
  answer: 'the answer: allow or deny',
  category: 'the category: one base category letter A to N',
  new_category: 'a complete new category definition: new_category { id (O to Z, then OO to ZZ, not yet used), name, description }, with category set to that id',
  scope: 'the scope: which targets it covers (e.g. "that app only")',
  duration: 'the duration: this effort only ("effort") or permanent for the repo ("permanent")',
};

export const decisionsPath = (repoDir) => path.join(repoDir, '.factory', 'decisions.jsonl');

const norm = (s) => String(s ?? '').toLowerCase().trim().replace(/\s+/g, ' ');

/** Normalised action signature: lowercase, trimmed, whitespace collapsed, `${verb} ${target}`. */
export function signature(input) {
  if (typeof input === 'string') return norm(input);
  if (!input || typeof input !== 'object') throw codedError('BAD_SIGNATURE', 'signature needs { verb, target } or a string');
  return norm(`${input.verb ?? ''} ${input.target ?? ''}`);
}

function validPart(part, a, known) {
  const v = a?.[part];
  switch (part) {
    case 'answer': return v === 'allow' || v === 'deny';
    case 'category': return typeof v === 'string' && (CATEGORIES.includes(v) || (!!known && known.includes(v)));
    case 'scope':
      if (typeof v === 'string') return v.trim().length > 0;
      return Array.isArray(v) && v.length > 0 && v.every((s) => typeof s === 'string' && s.trim().length > 0);
    case 'duration': return v === 'effort' || v === 'permanent';
    default: return false;
  }
}

function partText(part, known) {
  if (part !== 'category' || !known) return PART_TEXT[part];
  return `the category: a base category letter A to N${known.length ? `, a repo category of this repo (${known.join(', ')})` : ''}, `
    + 'or a new repo category the owner defines (new_category: id, name, description)';
}

/**
 * Is the answer clear? Lists missing/invalid parts and a follow-up question naming each.
 * opts.categories: the repo category ids the profile declares. Without it only A-N are categories.
 */
export function checkClear(answer, opts) {
  const known = Array.isArray(opts?.categories) ? opts.categories.filter(isRepoCategoryId) : null;
  const missing = PARTS.filter((p) => !validPart(p, answer, known));
  if (!missing.length) return { clear: true, missing: [], followup: null };
  const followup = `The answer is not clear yet. Please give ${missing.map((m) => partText(m, known)).join('; ')}.`;
  return { clear: false, missing, followup };
}

/** Problems with a new_category definition (empty list = valid). known: ids the profile already declares. */
export function newCategoryErrors(def, known = []) {
  if (!def || typeof def !== 'object' || Array.isArray(def)) return ['new_category must be an object { id, name, description }'];
  const errors = [];
  if (!isRepoCategoryId(def.id)) errors.push(`new_category.id ${JSON.stringify(def.id)} must be one or two letters from O to Z (base letters A-N, and so K, L and M, are never repo categories)`);
  else if (known.includes(def.id)) errors.push(`new_category.id ${def.id} is already a repo category of this repo`);
  for (const k of ['name', 'description']) {
    if (typeof def[k] !== 'string' || !def[k].trim()) errors.push(`new_category.${k} is required`);
  }
  return errors;
}

/**
 * checkClear plus a new_category definition, if the answer carries one: the defined id then counts as a
 * category, and it must be the answer's category. opts.categories as in checkClear.
 */
export function checkAnswer(answer, opts) {
  const given = Array.isArray(opts?.categories) ? opts.categories.filter(isRepoCategoryId) : null;
  if (answer?.new_category === undefined) return checkClear(answer, opts);
  const known = given || [];
  const bad = newCategoryErrors(answer.new_category, known).length > 0 || answer.category !== answer.new_category.id;
  const c = checkClear(answer, { categories: bad ? known : [...known, answer.new_category.id] });
  const missing = [...c.missing, ...(bad ? ['new_category'] : [])];
  if (!missing.length) return { clear: true, missing: [], followup: null };
  const followup = `The answer is not clear yet. Please give ${missing.map((m) => partText(m, known)).join('; ')}.`;
  return { clear: false, missing, followup };
}

/** Append one clear answer. Throws UNCLEAR_ANSWER (with .followup, .missing) and appends nothing otherwise. */
export function record(repoDir, { signature: sig, question, answer, answered_by, profile_version = null, effort = null, now, categories } = {}) {
  const c = checkAnswer(answer, categories === undefined ? undefined : { categories });
  if (!c.clear) throw codedError('UNCLEAR_ANSWER', c.followup, { followup: c.followup, missing: c.missing });
  if (typeof answered_by !== 'string' || !answered_by.trim()) throw codedError('MISSING_ANSWERED_BY', 'record requires answered_by');
  const s = signature(sig);
  if (!s) throw codedError('BAD_SIGNATURE', 'empty signature');
  if (answer.duration === 'effort' && !effort) throw codedError('MISSING_EFFORT', 'an effort-scoped answer needs the effort');
  if (answer.new_category !== undefined && !OWNER_ANSWERERS.includes(answered_by)) {
    throw codedError('NOT_OWNER', `only the owner creates a repo category (answered_by ${JSON.stringify(answered_by)})`);
  }
  const { answer: verdict, category, scope, duration, ...extra } = answer;
  const at = now ? new Date(now).toISOString() : new Date().toISOString();
  const entry = {
    ...extra,
    signature: s,
    question: String(question ?? ''),
    answer: verdict,
    category,
    scope,
    duration,
    answered_by,
    answered_at: at,
    profile_version,
    effort,
  };
  const v = validate(loadSchema('decision'), entry);
  if (!v.ok) throw codedError('INVALID_DECISION', v.errors.join('; '), { errors: v.errors });
  appendLine(decisionsPath(repoDir), entry);
  return entry;
}

// ---------- line references (D54) ----------
// A decisions line is named by the sha256 of its exact text (no line ending): `sha256:<64 hex>`. An authority version
// approved through growth carries this reference to the line holding the owner's answer.
export const DECISION_REF_RE = /^sha256:[0-9a-f]{64}$/;
export const decisionLineRef = (lineText) => `sha256:${sha256(String(lineText).replace(/\r$/, ''))}`;

function rawLines(repoDir) {
  const file = decisionsPath(repoDir);
  if (!existsSync(file)) return [];
  return retrySharing(() => readFileSync(file, 'utf8')).split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l.trim());
}

/** The line (parsed, plus its ref) whose text hashes to ref, or null. A torn or non-JSON line never matches. */
export function findDecisionByRef(repoDir, ref) {
  if (typeof ref !== 'string' || !DECISION_REF_RE.test(ref)) return null;
  for (const line of rawLines(repoDir)) {
    if (decisionLineRef(line) !== ref) continue;
    try { return { ref, entry: fromV1(JSON.parse(line)), line }; } catch { return null; }
  }
  return null;
}

/** The ref of the (last) line recording this entry (same signature and answered_at), or null. */
export function refForEntry(repoDir, entry) {
  if (!entry?.signature || !entry?.answered_at) return null;
  let found = null;
  for (const line of rawLines(repoDir)) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e?.signature === entry.signature && e?.answered_at === entry.answered_at) found = decisionLineRef(line);
  }
  return found;
}

/** All recorded entries (history included). */
export function readDecisions(repoDir) {
  return readJsonl(decisionsPath(repoDir)).map(fromV1);
}

/** Latest entry for the signature that applies: permanent ones always, effort ones only in their effort. */
export function lookup(repoDir, sig, { effort } = {}) {
  const s = signature(sig);
  const all = readDecisions(repoDir);
  for (let i = all.length - 1; i >= 0; i--) {
    const e = all[i];
    if (e.signature !== s) continue;
    if (e.duration === 'permanent') return e;
    if (e.duration === 'effort' && effort && e.effort === effort) return e;
  }
  return null;
}

/**
 * Look up first; if not found, ask (via the async `ask` callback) until the answer is clear,
 * then record it. Follow-up replies are merged over the earlier partial answer, so a reply
 * may give only the missing parts.
 * ask({ signature, text, kind: 'question'|'followup', missing, question, proposed }) -> answer object
 * (or null/undefined for "no answer": throws NO_ANSWER).
 */
export async function resolve(repoDir, { signature: sig, question, proposed } = {}, {
  ask, effort = null, answered_by, profile_version = null, maxRounds = 5, categories,
} = {}) {
  const copts = categories === undefined ? undefined : { categories };
  const s = signature(sig);
  const found = lookup(repoDir, s, { effort });
  if (found) return { source: 'decisions', entry: found, asked: 0 };
  if (typeof ask !== 'function') throw codedError('NO_ASK', `no decision recorded for "${s}" and no way to ask`);

  let merged = {};
  let missing = [];
  let text = question;
  let followup = null; // the last follow-up question, carried on NO_ANSWER so the caller can ask it
  let kind = 'question';
  for (let asked = 1; asked <= maxRounds; asked++) {
    const reply = await ask({ signature: s, text, kind, missing, question, proposed });
    if (reply == null) throw codedError('NO_ANSWER', `no answer for "${s}"`, { signature: s, asked, missing, followup });
    for (const [k, v] of Object.entries(reply)) if (v !== undefined) merged[k] = v;
    const c = checkAnswer(merged, copts);
    if (c.clear) {
      const by = reply.answered_by || merged.answered_by || answered_by;
      const { answered_by: _drop, ...answerObj } = merged;
      const entry = record(repoDir, { signature: s, question, answer: answerObj, answered_by: by, profile_version, effort, categories });
      return { source: 'owner', entry, asked };
    }
    // Drop invalid values so a follow-up reply that omits them doesn't inherit garbage.
    for (const m of c.missing) delete merged[m];
    missing = c.missing;
    kind = 'followup';
    followup = c.followup;
    text = `${c.followup} (Question was: ${question})`;
    if (asked === maxRounds) {
      throw codedError('UNCLEAR_ANSWER', c.followup, { followup: c.followup, missing: c.missing, signature: s, asked });
    }
  }
  throw codedError('UNCLEAR_ANSWER', 'unreachable');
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

const catsFlag = (flags) => (typeof flags.categories === 'string'
  ? { categories: flags.categories.split(',').map((c) => c.trim()).filter(Boolean) } : undefined);

const USAGE = `usage:
  decisions.mjs lookup <repo> "<verb target>" [--effort E]
  decisions.mjs check '<answer json>' [--categories O,P]
  decisions.mjs record <repo> "<verb target>" --question "..." --answer allow|deny --category X
                --scope "..." --duration effort|permanent --by WHO [--effort E] [--profile-version N]
                [--categories O,P] [--new-category '{"id":"O","name":"...","description":"..."}']
                [--holder S --home FACTORY_HOME]   in a git checkout: S must hold factory-config:<repo> (factory-commit lock)
  --categories: the repo category ids the profile declares (a new category is defined only by the owner)
  decisions.mjs list <repo>
  decisions.mjs signature "<verb>" "<target>"`;

async function main(argv) {
  const [cmd, ...rest] = argv;
  const { pos, flags } = parseArgs(rest);
  switch (cmd) {
    case 'signature':
      console.log(signature({ verb: pos[0], target: pos.slice(1).join(' ') }));
      return 0;
    case 'lookup': {
      const e = lookup(pos[0], pos[1], { effort: flags.effort });
      console.log(e ? JSON.stringify(e, null, 2) : 'not found');
      return e ? 0 : 1;
    }
    case 'check': {
      const c = checkAnswer(JSON.parse(pos[0]), catsFlag(flags));
      console.log(JSON.stringify(c, null, 2));
      return c.clear ? 0 : 1;
    }
    case 'record': {
      // In a git checkout (a factory worktree), a decisions line is written only under the factory-config lease (D34).
      if (spawnSync('git', ['rev-parse', '--git-dir'], { cwd: pos[0], windowsHide: true }).status === 0) {
        const { assertConfigLease } = await import('./factory-commit.mjs');
        await assertConfigLease(path.resolve(pos[0]), {
          holder: typeof flags.holder === 'string' ? flags.holder : undefined,
          home: typeof flags.home === 'string' ? flags.home : undefined,
          base: typeof flags.base === 'string' ? flags.base : 'gate',
        });
      }
      const answer = {};
      for (const k of ['answer', 'category', 'scope', 'duration']) if (typeof flags[k] === 'string') answer[k] = flags[k];
      if (typeof flags['new-category'] === 'string') answer.new_category = JSON.parse(flags['new-category']);
      const pv = flags['profile-version'];
      const e = record(pos[0], {
        signature: pos[1], question: flags.question, answer, answered_by: flags.by,
        effort: typeof flags.effort === 'string' ? flags.effort : null,
        profile_version: typeof pv === 'string' ? Number(pv) : null,
        categories: catsFlag(flags)?.categories,
      });
      console.log(JSON.stringify(e, null, 2));
      return 0;
    }
    case 'list':
      for (const e of readDecisions(pos[0])) {
        console.log(`${e.answered_at}  ${e.answer.padEnd(5)} ${e.category}  ${e.signature}  [${[].concat(e.scope).join(', ')}; ${e.duration}${e.duration === 'effort' ? ` ${e.effort}` : ''}]`);
      }
      return 0;
    default:
      console.error(USAGE);
      return cmd ? 2 : 0;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => {
    console.error(`decisions: ${err.code ? `${err.code}: ` : ''}${err.message}`);
    if (err.followup) console.error(`follow-up: ${err.followup}`);
    process.exitCode = 1;
  });
}
