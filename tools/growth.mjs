#!/usr/bin/env node
// Growth: what the orchestrator does with a session's `unmapped_action` need.
// 1. Classify the signature against the current profile: already bound, Patrick-only or denied
//    => return that (nothing asked, nothing written).
// 2. Otherwise decisions.resolve: the decisions file is looked up first (never re-asked); if not
//    found, Patrick is asked until the answer is clear, and the answer is recorded.
// 3. Apply the answer as the next profile version:
//    K/L/M (allow or deny) => patrick_only, never a binding; deny => denied; allow => a new binding.
//    Growth only adds or narrows: it never edits role_grants or authority files, and never widens
//    an existing entry. When a binding is added, the orchestrator must render a new authority
//    version and resume the session as a copy (authority never arrives by message):
//    `needsNewAuthority: true`.
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve as resolveDecision, signature } from './decisions.mjs';
import { loadProfile, writeProfileVersion, classify, loadAuthority, PATRICK_ONLY } from './profile.mjs';
import { codedError } from './lib/fsutil.mjs';

/** Split a need into { verb, target, signature }. A bare signature's first word is the verb. */
export function actionOf(need) {
  if (need?.verb && need?.target) {
    return { verb: String(need.verb), target: String(need.target), signature: signature({ verb: need.verb, target: need.target }) };
  }
  const sig = signature(need?.signature ?? '');
  if (!sig) throw codedError('BAD_NEED', 'an unmapped_action need requires a signature (or verb + target)');
  const i = sig.indexOf(' ');
  if (i < 0) throw codedError('BAD_NEED', `signature "${sig}" needs a verb and a target`);
  return { verb: sig.slice(0, i), target: sig.slice(i + 1), signature: sig };
}

/**
 * classify() for one effort: bindings recorded for another effort (duration 'effort') don't apply.
 * Use this instead of profile.classify when the profile may hold effort-scoped bindings.
 */
export function classifyFor(profile, action, { effort } = {}) {
  const p = { ...profile, bindings: (profile?.bindings || []).filter((b) => !b.effort || b.effort === effort) };
  return classify(p, action);
}

/** Does the session (or its role) already hold `category` in the effort's current authority? */
function holds(effortDir, { session, role }, category) {
  if (!effortDir || (!session && !role)) return null; // unknown
  let auth;
  try {
    auth = loadAuthority(effortDir);
  } catch (err) {
    if (err.code === 'VERSION_EDITED') throw err;
    return null;
  }
  if (!auth) return false;
  const g = auth.data?.grants || {};
  return [session, role].filter(Boolean).some((k) => (g[k] || []).includes(category));
}

/** profile_version the effort's current authority was rendered from (null if unknown). */
function authorityProfileVersion(effortDir) {
  if (!effortDir) return null;
  try {
    const a = loadAuthority(effortDir);
    return Number.isInteger(a?.data?.profile_version) ? a.data.profile_version : null;
  } catch (err) {
    if (err.code === 'VERSION_EDITED') throw err;
    return null;
  }
}

function questionFor(need, act) {
  if (need.question) return String(need.question);
  const trying = need.trying_to || need.what;
  return `A session wants to: ${act.signature}${trying ? ` (trying to ${trying})` : ''}. `
    + `Proposed category ${need.proposed_category ?? need.proposed?.category ?? '?'}. `
    + 'Allow or deny, which category, which scope (targets), and for this effort only or permanent for the repo?';
}

/**
 * handleUnmapped(repoDir, effortDir, need, { ask, effort, answered_by, session?, role? })
 *   -> { resolution: 'grantable'|'patrick_only'|'denied'|'hold', category, signature, source,
 *        entry, decision, asked, needsNewAuthority, profileVersion, profileChanged, pending?, missing?, followup? }
 * resolution 'hold' + pending: true means Patrick has not answered clearly yet (keep the need open).
 */
export async function handleUnmapped(repoDir, effortDir, need, opts = {}) {
  const { ask, effort = null, answered_by } = opts;
  const who = { session: opts.session ?? need?.session ?? null, role: opts.role ?? need?.role ?? null };
  const cur = loadProfile(repoDir);
  if (!cur) throw codedError('NO_PROFILE', `no profile in ${path.join(repoDir, '.factory')}: adopt the repo first (tools/adopt.mjs)`);
  const act = actionOf(need);
  const base = { signature: act.signature, profileVersion: cur.version, profileChanged: false };

  // 1. Already mapped?
  const c = classifyFor(cur.profile, act, { effort });
  if (c.resolution !== 'hold') {
    const held = c.resolution === 'grantable' ? holds(effortDir, who, c.category) : null;
    const stale = c.resolution === 'grantable' && authorityProfileVersion(effortDir) !== null
      && authorityProfileVersion(effortDir) < cur.version;
    return {
      ...base, resolution: c.resolution, category: c.category, entry: c.entry, source: 'profile', decision: null, asked: 0,
      needsNewAuthority: c.resolution === 'grantable' && (held === false || stale),
    };
  }

  // 2. Decisions file first, then Patrick until clear.
  const proposedCategory = need.proposed_category ?? need.proposed?.category;
  let r;
  try {
    r = await resolveDecision(repoDir, {
      signature: act.signature,
      question: questionFor(need, act),
      proposed: { category: proposedCategory, ...(need.proposed?.scope ? { scope: need.proposed.scope } : {}) },
    }, { ask, effort, answered_by, profile_version: cur.version + 1 });
  } catch (err) {
    if (!['NO_ANSWER', 'UNCLEAR_ANSWER', 'NO_ASK'].includes(err.code)) throw err;
    return {
      ...base, resolution: 'hold', category: null, entry: null, source: null, decision: null, asked: err.asked ?? 0,
      needsNewAuthority: false, pending: true, missing: err.missing || [], followup: err.followup || null, reason: err.code,
    };
  }
  const d = r.entry;

  // 3. Apply: only adds entries. K/L/M never become bindings.
  const next = structuredClone(cur.profile);
  delete next.version;
  let section;
  let entry;
  if (PATRICK_ONLY.includes(d.category)) {
    section = 'patrick_only';
    entry = { verb: act.verb, target: act.target, category: d.category, reason: `${d.answer === 'deny' ? 'denied for sessions' : 'Patrick only'}: ${[].concat(d.scope).join('; ')}`, decision: d.signature };
  } else if (d.answer === 'deny') {
    section = 'denied';
    entry = { verb: act.verb, target: act.target, category: d.category, scope: d.scope, decision: d.signature };
  } else {
    section = 'bindings';
    entry = { verb: act.verb, target: act.target, category: d.category, scope: d.scope, decision: d.signature };
    if (d.duration === 'effort') entry.effort = d.effort;
    if (typeof d.lease === 'string' && d.lease) {
      const resources = next.resources || [];
      if (!resources.some((x) => x.id === d.lease)) {
        if (d.kind !== 'exclusive' && d.kind !== 'counted') {
          throw codedError('UNDECLARED_RESOURCE', `answer names lease "${d.lease}" which the profile does not declare (give kind exclusive|counted to declare it)`);
        }
        resources.push({ id: d.lease, kind: d.kind, ...(d.kind === 'counted' ? { slots: Number.isInteger(d.slots) && d.slots > 0 ? d.slots : 2 } : {}) });
        next.resources = resources;
      }
      entry.lease = d.lease;
    }
  }
  next[section] = [...(next[section] || []), entry];

  const w = writeProfileVersion(repoDir, next);
  const resolution = section === 'bindings' ? 'grantable' : section === 'denied' ? 'denied' : 'patrick_only';
  let needsNewAuthority = false;
  if (resolution === 'grantable') {
    // The profile changed, so the effort's authority must be re-rendered against it; if the session
    // also lacks the category, the new version must add the grant (Patrick-approved by this answer).
    needsNewAuthority = true;
  }
  return {
    ...base, resolution, category: d.category, entry, source: r.source, decision: d, asked: r.asked,
    needsNewAuthority, grantMissing: resolution === 'grantable' ? holds(effortDir, who, d.category) === false : false,
    profileVersion: w.version, profileChanged: true, path: w.path,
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
  growth.mjs handle <repo> (--need <need.json> | --signature "<verb target>" [--proposed X] [--trying-to "..."])
             [--effort E] [--effort-dir DIR] [--session S] [--role R]
             [--answer '<json>' [--followup '<json>'] --by WHO]
  Prints the result as JSON. Without --answer, an action with no recorded decision stays on hold
  (pending: true) and nothing is written. --followup gives the reply to a follow-up question.`;

async function main(argv) {
  const [cmd, ...rest] = argv;
  const { pos, flags } = parseArgs(rest);
  if (cmd !== 'handle' || !pos[0]) { console.error(USAGE); return cmd ? 2 : 0; }
  const need = typeof flags.need === 'string'
    ? JSON.parse(readFileSync(flags.need, 'utf8').replace(/^﻿/, ''))
    : { kind: 'unmapped_action', signature: flags.signature, proposed_category: flags.proposed, trying_to: flags['trying-to'] };
  const replies = [flags.answer, flags.followup].filter((x) => typeof x === 'string').map((x) => JSON.parse(x));
  const ask = replies.length ? async () => (replies.length ? replies.shift() : null) : undefined;
  const res = await handleUnmapped(pos[0], typeof flags['effort-dir'] === 'string' ? flags['effort-dir'] : null, need, {
    ask,
    effort: typeof flags.effort === 'string' ? flags.effort : null,
    answered_by: typeof flags.by === 'string' ? flags.by : undefined,
    session: typeof flags.session === 'string' ? flags.session : undefined,
    role: typeof flags.role === 'string' ? flags.role : undefined,
  });
  console.log(JSON.stringify(res, null, 2));
  return res.pending ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => {
    console.error(`growth: ${err.code ? `${err.code}: ` : ''}${err.message}`);
    process.exitCode = 1;
  });
}
