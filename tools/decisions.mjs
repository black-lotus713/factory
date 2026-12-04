#!/usr/bin/env node
// Decisions file: <repo>/.factory/decisions.jsonl, one clear answer from Patrick per line.
// The orchestrator looks a signature up here before asking, so nothing is asked twice.
// A clear answer has all four parts: allow/deny, category, scope, duration.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { appendLine, readJsonl, codedError } from './lib/fsutil.mjs';
import { validate, loadSchema } from './lib/jsonschema.mjs';

export const CATEGORIES = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N'];
const PARTS = ['answer', 'category', 'scope', 'duration'];

const PART_TEXT = {
  answer: 'the answer: allow or deny',
  category: 'the category: one base category letter A to N',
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

function validPart(part, a) {
  const v = a?.[part];
  switch (part) {
    case 'answer': return v === 'allow' || v === 'deny';
    case 'category': return typeof v === 'string' && CATEGORIES.includes(v);
    case 'scope':
      if (typeof v === 'string') return v.trim().length > 0;
      return Array.isArray(v) && v.length > 0 && v.every((s) => typeof s === 'string' && s.trim().length > 0);
    case 'duration': return v === 'effort' || v === 'permanent';
    default: return false;
  }
}

/** Is the answer clear? Lists missing/invalid parts and a follow-up question naming each. */
export function checkClear(answer) {
  const missing = PARTS.filter((p) => !validPart(p, answer));
  if (!missing.length) return { clear: true, missing: [], followup: null };
  const followup = `The answer is not clear yet. Please give ${missing.map((m) => PART_TEXT[m]).join('; ')}.`;
  return { clear: false, missing, followup };
}

/** Append one clear answer. Throws UNCLEAR_ANSWER (with .followup, .missing) and appends nothing otherwise. */
export function record(repoDir, { signature: sig, question, answer, answered_by, profile_version = null, effort = null, now } = {}) {
  const c = checkClear(answer);
  if (!c.clear) throw codedError('UNCLEAR_ANSWER', c.followup, { followup: c.followup, missing: c.missing });
  if (typeof answered_by !== 'string' || !answered_by.trim()) throw codedError('MISSING_ANSWERED_BY', 'record requires answered_by');
  const s = signature(sig);
  if (!s) throw codedError('BAD_SIGNATURE', 'empty signature');
  if (answer.duration === 'effort' && !effort) throw codedError('MISSING_EFFORT', 'an effort-scoped answer needs the effort');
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

/** All recorded entries (history included). */
export function readDecisions(repoDir) {
  return readJsonl(decisionsPath(repoDir));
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
  ask, effort = null, answered_by, profile_version = null, maxRounds = 5,
} = {}) {
  const s = signature(sig);
  const found = lookup(repoDir, s, { effort });
  if (found) return { source: 'decisions', entry: found, asked: 0 };
  if (typeof ask !== 'function') throw codedError('NO_ASK', `no decision recorded for "${s}" and no way to ask`);

  let merged = {};
  let missing = [];
  let text = question;
  let kind = 'question';
  for (let asked = 1; asked <= maxRounds; asked++) {
    const reply = await ask({ signature: s, text, kind, missing, question, proposed });
    if (reply == null) throw codedError('NO_ANSWER', `no answer for "${s}"`, { signature: s, asked, missing });
    for (const [k, v] of Object.entries(reply)) if (v !== undefined) merged[k] = v;
    const c = checkClear(merged);
    if (c.clear) {
      const by = reply.answered_by || merged.answered_by || answered_by;
      const { answered_by: _drop, ...answerObj } = merged;
      const entry = record(repoDir, { signature: s, question, answer: answerObj, answered_by: by, profile_version, effort });
      return { source: 'patrick', entry, asked };
    }
    // Drop invalid values so a follow-up reply that omits them doesn't inherit garbage.
    for (const m of c.missing) delete merged[m];
    missing = c.missing;
    kind = 'followup';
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

const USAGE = `usage:
  decisions.mjs lookup <repo> "<verb target>" [--effort E]
  decisions.mjs check '<answer json>'
  decisions.mjs record <repo> "<verb target>" --question "..." --answer allow|deny --category X
                --scope "..." --duration effort|permanent --by WHO [--effort E] [--profile-version N]
  decisions.mjs list <repo>
  decisions.mjs signature "<verb>" "<target>"`;

function main(argv) {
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
      const c = checkClear(JSON.parse(pos[0]));
      console.log(JSON.stringify(c, null, 2));
      return c.clear ? 0 : 1;
    }
    case 'record': {
      const answer = {};
      for (const k of ['answer', 'category', 'scope', 'duration']) if (typeof flags[k] === 'string') answer[k] = flags[k];
      const pv = flags['profile-version'];
      const e = record(pos[0], {
        signature: pos[1], question: flags.question, answer, answered_by: flags.by,
        effort: typeof flags.effort === 'string' ? flags.effort : null,
        profile_version: typeof pv === 'string' ? Number(pv) : null,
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
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(`decisions: ${err.code ? `${err.code}: ` : ''}${err.message}`);
    if (err.followup) console.error(`follow-up: ${err.followup}`);
    process.exitCode = 1;
  }
}
