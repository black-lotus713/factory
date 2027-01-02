#!/usr/bin/env node
// Quality gates for an item. Every record is one line in items/<item>/gates.jsonl and names the exact thing it judged
// (the spec's hash, the plan's hash, or the commit in every repo), so any later change needs a new review by itself.
//
//   spec      a fresh reviewer tries to break the spec (never its author), then the owner approves that same text
//   plan      bugs only: root cause and plan, before any code
//   commit    the exact commits
// plan and commit take three different sessions: one asks, one reviews, one decides (D78).
// proof and preview records are written by proof.mjs and preview.mjs, which run the commands themselves.
import {
  appendLine, cli, codedError, existsSync, isPrimary, lf, list, now, parseArgs, path, print, readConfig, readFileSync, readJsonl, str, tryGit, globMatch, sha,
} from './lib/common.mjs';
import { sha256 } from './lib/fsutil.mjs';
import { withLock } from './lib/lock.mjs';
import { actionsOf, itemDir, loadItem, loadSession, setState, subjectOf } from './item.mjs';
import { loadSetup } from './setup.mjs';

export const THREE = Object.freeze(['plan', 'commit']);
const file = (home, id, f) => path.join(itemDir(home, id), f);
export const gatesFile = (home, id) => file(home, id, 'gates.jsonl');
export const records = (home, id) => readJsonl(gatesFile(home, id));
const add = (home, id, rec) => { const r = { at: now(), ...rec }; appendLine(gatesFile(home, id), r); return r; };
const locked = (home, id, fn) => withLock(`${gatesFile(home, id)}.lock`, async () => fn());

const textOf = (home, id, f) => {
  if (!existsSync(file(home, id, f))) throw codedError('NO_FILE', `${file(home, id, f)} doesn't exist yet`);
  return lf(readFileSync(file(home, id, f), 'utf8'));
};
/** The thing a gate judges, right now. */
export function subject(home, id, gate) {
  if (gate === 'spec' || gate === 'plan') return `${gate}:${sha256(textOf(home, id, `${gate}.md`))}`;
  return subjectOf(loadItem(home, id));
}

// ---------- the spec ----------

/** Rule and agent files a spec must account for in a repo, at the branch it merges into: { file: sha256 }. */
export function ruleFiles(r, setup) {
  const ref = sha(r.dir, `refs/remotes/${r.remote}/${r.target}`) || sha(r.dir, `refs/heads/${r.target}`);
  const globs = ['CLAUDE.md', '**/CLAUDE.md', 'AGENTS.md', '**/AGENTS.md', '.claude/rules/**', '.github/copilot-instructions.md', 'CONTRIBUTING.md', ...setup.rule_files];
  const files = tryGit(r.dir, ['ls-tree', '-r', '--name-only', '-z', ref]).raw.split('\0').filter((f) => f && globs.some((g) => globMatch(g, f)));
  return Object.fromEntries(files.map((f) => [f, sha256(lf(tryGit(r.dir, ['show', `${ref}:${f}`]).raw))]));
}

/** The spec's one ```json block. */
export function specData(home, id) {
  const blocks = [...textOf(home, id, 'spec.md').matchAll(/^```json[ \t]*\n([\s\S]*?)^```[ \t]*$/gm)];
  if (blocks.length !== 1) throw codedError('SPEC_REFUSED', `spec.md needs exactly one \`\`\`json block, found ${blocks.length}`);
  try { return JSON.parse(blocks[0][1]); } catch (err) { throw codedError('SPEC_REFUSED', `spec.md's json block doesn't parse: ${err.message}`); }
}

/** Every reason to refuse the spec: uncovered repo rules, rules without tests, tests above the lowest level. */
export function checkSpec(home, id) {
  const item = loadItem(home, id);
  const s = specData(home, id);
  const e = [];
  const setups = Object.fromEntries(item.repos.map((r) => [r.name, loadSetup(r.dir, { remote: r.remote }).setup]));
  const covered = Array.isArray(s.repo_rules) ? s.repo_rules : [];
  for (const r of item.repos) {
    for (const [f, hash] of Object.entries(ruleFiles(r, setups[r.name]))) {
      const c = covered.find((x) => x.repo === r.name && x.file === f);
      if (!c) e.push(`${r.name}: ${f} is not accounted for in repo_rules (sha256 ${hash})`);
      else if (c.sha256 !== hash) e.push(`${r.name}: ${f} changed since the spec read it (now ${hash})`);
      else if (!String(c.how || '').trim()) e.push(`${r.name}: ${f}: say how the plan follows it, or why nothing in it applies`);
    }
  }
  const rules = Array.isArray(s.rules) ? s.rules : [];
  if (!rules.length) e.push('rules: the spec states no rule to prove');
  const ids = new Set(); const allTests = [];
  for (const rule of rules) {
    const at = `rule ${rule?.id ?? '?'}`;
    if (!/^[\w.-]+$/.test(rule?.id || '') || ids.has(rule.id)) e.push(`${at}: needs its own id`);
    ids.add(rule?.id);
    if (!String(rule?.text || '').trim()) e.push(`${at}: needs its text`);
    if (!Array.isArray(rule?.tests) || !rule.tests.length) { e.push(`${at}: names no test`); continue; }
    for (const t of rule.tests) {
      const setup = setups[t.repo];
      if (!setup) { e.push(`${at}: test repo ${JSON.stringify(t.repo)} is not in this item`); continue; }
      const lv = setup.tests.levels.indexOf(t.level);
      if (lv < 0) e.push(`${at}: level ${JSON.stringify(t.level)} is not one of ${setup.tests.levels.join(', ')}`);
      if (!t.file || !t.command) e.push(`${at}: each test needs a file and the command that runs just it`);
      if (/(^|\/)\.\.(\/|$)|^[/\\]|^\w:/.test(t.file || '')) e.push(`${at}: test file must be a path inside the repo`);
      if (typeof t.existing !== 'boolean') e.push(`${at}: say whether the test exists already (existing: true or false)`);
      if (t.existing === false && !String(t.looked_in || '').trim()) e.push(`${at}: look for an existing test first and say where (looked_in)`);
      if (lv > 0 && lv === setup.tests.levels.length - 1 && !String(t.reason || '').trim()) e.push(`${at}: a ${t.level} test needs a stated reason no lower level covers it`);
      allTests.push({ ...t, top: lv === setup.tests.levels.length - 1 });
    }
  }
  if (!('core_flow' in s)) e.push('core_flow: name the core user flow this belongs to, or null');
  else if (s.core_flow !== null) {
    if (!Object.values(setups).some((x) => x.core_flows.some((f) => f.name === s.core_flow))) e.push(`core_flow: ${JSON.stringify(s.core_flow)} is not a core flow in any of these repos' setups`);
    if (!allTests.some((t) => t.top)) e.push(`core_flow: ${s.core_flow} needs an end-to-end test as well, even where lower levels cover it`);
  }
  if (!Array.isArray(s.consequential)) e.push('consequential: list what in this change is consequential, or []');
  else for (const c of s.consequential) if (!c?.name || !c?.why) e.push('consequential: each needs a name and why');
  return { ok: e.length === 0, errors: e, spec: s };
}

// ---------- records ----------

const last = (rs, f) => rs.filter(f).at(-1) || null;
function assertPerson(by) { if (!/^[A-Za-z0-9][\w.-]*$/.test(by || '')) throw codedError('BAD_BY', 'say who you are: --by <session name>'); }
const ownerSaid = (rs, what, sub) => rs.some((r) => r.type === 'owner' && r.what === what && r.subject === sub);

/** A repeat review of the same text or commits after a failed one is the owner's call; after a change it is standing. */
export function repeatReview(rs, gate, sub) {
  const prev = last(rs, (r) => r.gate === gate && (r.type === 'review' || r.type === 'decide'));
  if (!prev) return { allowed: true, why: 'first review' };
  if (prev.subject !== sub) return { allowed: true, why: 'changed since the last review (standing approval)' };
  if (prev.verdict === 'pass') return { allowed: false, why: 'already passed, unchanged: nothing to review again', code: 'ALREADY_PASSED' };
  if (ownerSaid(rs, `re-review:${gate}`, sub)) return { allowed: true, why: 'the owner approved another look' };
  return { allowed: false, why: 'it failed and nothing changed since: another review needs the owner', code: 'REVIEW_NEEDS_OWNER' };
}

export async function request(home, id, gate, { by } = {}) {
  assertPerson(by);
  if (!THREE.includes(gate)) throw codedError('BAD_GATE', `only ${THREE.join(' and ')} are requested`);
  const item = loadItem(home, id);
  if (gate === 'plan' && item.kind !== 'bug') throw codedError('BAD_GATE', 'the plan gate is for bugs');
  if (gate === 'commit' && item.kind === 'bug' && !status(home, id, 'plan').passed) throw codedError('PLAN_FIRST', 'the root cause and plan must pass before the commit gate');
  return locked(home, id, () => {
    const rs = records(home, id); const sub = subject(home, id, gate);
    const rep = repeatReview(rs, gate, sub);
    if (!rep.allowed) throw codedError(rep.code, rep.why);
    return add(home, id, { type: 'request', gate, by, subject: sub, note: rep.why });
  });
}

/** The reviewer's finding. For spec it is the whole gate; for plan and commit a gate session still decides. */
export async function review(home, id, gate, { by, verdict, findings = '', flags = [] } = {}) {
  assertPerson(by);
  if (!['spec', ...THREE].includes(gate)) throw codedError('BAD_GATE', `no gate ${gate}`);
  if (!['pass', 'fail'].includes(verdict)) throw codedError('BAD_VERDICT', 'verdict is pass or fail');
  if (!String(findings).trim()) throw codedError('NO_FINDINGS', 'say what you tried and what you found');
  if (gate === 'spec') { const c = checkSpec(home, id); if (verdict === 'pass' && !c.ok) throw codedError('SPEC_REFUSED', c.errors.join('; '), { errors: c.errors }); }
  return locked(home, id, () => {
    const rs = records(home, id); const sub = subject(home, id, gate);
    if (gate === 'spec') {
      const me = loadSession(home, id, by);
      if (me?.role === 'spec-author' || rs.some((r) => r.type === 'author' && r.by === by)) throw codedError('SAME_SESSION', `${by} wrote this spec; a fresh session reviews it`);
      const rep = repeatReview(rs, gate, sub);
      if (!rep.allowed) throw codedError(rep.code, rep.why);
    } else {
      const req = last(rs, (r) => r.type === 'request' && r.gate === gate);
      if (!req || req.subject !== sub) throw codedError('NOT_REQUESTED', `nobody asked for the ${gate} gate on ${sub}`);
      if (req.by === by) throw codedError('SAME_SESSION', `${by} asked for this gate and can't review it`);
      if (rs.some((r) => r.type === 'review' && r.gate === gate && r.at >= req.at && r.subject === sub)) throw codedError('ALREADY_REVIEWED', 'this request already has its review');
      if (loadSession(home, id, by)?.role === 'worker') throw codedError('SAME_SESSION', 'a worker of this item can\'t review it');
    }
    return add(home, id, { type: 'review', gate, by, subject: sub, verdict, findings, ...(flags.length ? { flags } : {}) });
  });
}

/** The gate session's decision on a reviewed plan or commit. */
export async function decide(home, id, gate, { by, verdict, findings = '' } = {}) {
  assertPerson(by);
  if (!THREE.includes(gate)) throw codedError('BAD_GATE', `only ${THREE.join(' and ')} are decided`);
  if (!['pass', 'fail'].includes(verdict)) throw codedError('BAD_VERDICT', 'verdict is pass or fail');
  return locked(home, id, () => {
    const rs = records(home, id); const sub = subject(home, id, gate);
    const req = last(rs, (r) => r.type === 'request' && r.gate === gate);
    const rev = last(rs, (r) => r.type === 'review' && r.gate === gate && r.subject === sub);
    if (!req || req.subject !== sub || !rev || rev.at < req.at) throw codedError('NOT_REVIEWED', `${sub} has no finished review for this request`);
    if ([req.by, rev.by].includes(by)) throw codedError('SAME_SESSION', 'the session asking, the reviewer, and the gate must all be different');
    if (loadSession(home, id, by)?.role === 'worker') throw codedError('SAME_SESSION', 'a worker of this item can\'t decide its gate');
    if (verdict === 'pass' && rev.verdict !== 'pass') throw codedError('REVIEW_FAILED', 'the review failed: fix it, or fail the gate');
    return add(home, id, { type: 'decide', gate, by, subject: sub, verdict, findings, asked_by: req.by, reviewed_by: rev.by });
  });
}

/** { passed, stale, record, why } for a gate against what is there now, or against `at`, a subject that is known already. */
export function status(home, id, gate, { at } = {}) {
  const rs = records(home, id);
  let sub;
  try { sub = at ?? subject(home, id, gate); } catch (err) { return { gate, passed: false, why: err.message }; }
  const type = gate === 'spec' ? 'review' : THREE.includes(gate) ? 'decide' : 'run';
  const rec = last(rs, (r) => r.type === type && r.gate === gate);
  if (!rec) return { gate, passed: false, why: `${gate}: not done yet` };
  if (rec.subject !== sub) return { gate, passed: false, stale: true, record: rec, why: `${gate}: changed since it was judged` };
  return { gate, passed: rec.verdict === 'pass', record: rec, subject: sub, why: rec.verdict === 'pass' ? `${gate}: passed` : `${gate}: failed` };
}
export function specApproved(home, id) {
  const s = status(home, id, 'spec');
  if (!s.passed) return { ok: false, why: s.why };
  return ownerSaid(records(home, id), 'spec', s.subject) ? { ok: true, why: 'spec: approved by the owner' } : { ok: false, why: 'spec: reviewed, waiting for the owner' };
}
/** A worker may start: the spec is approved and, for a bug, its plan has passed. */
export function mayBuild(home, id) {
  const s = specApproved(home, id);
  if (!s.ok) return s;
  if (loadItem(home, id).kind === 'bug') { const p = status(home, id, 'plan'); if (!p.passed) return { ok: false, why: p.why }; }
  return { ok: true, why: 'ready to build' };
}

/** Record a proof or preview run (called only by proof.mjs and preview.mjs). */
export const recordRun = (home, id, rec) => locked(home, id, () => {
  if (subject(home, id, rec.gate) !== rec.subject) throw codedError('CHANGED_DURING_RUN', 'the commits changed while it ran: run it again');
  return add(home, id, { type: 'run', ...rec });
});

const WHAT_RE = /^(spec|ship|release:[\w.-]+|re-review:(spec|plan|commit))$/;
/**
 * The owner's yes, for exactly what is there now. `expect` is the subject the owner was shown. An item on another
 * machine gets it by mail from the primary, since only that machine writes its files.
 */
export async function ownerOk(home, id, what, { expect, words, item: known } = {}) {
  if (!WHAT_RE.test(what)) throw codedError('BAD_WHAT', 'what is spec, ship, release:<name>, or re-review:<gate>');
  if (!expect) throw codedError('SHOW_IT_FIRST', 'pass --subject: the exact subject the owner was shown (gates.mjs status prints it)');
  if (!String(words || '').trim()) throw codedError('OWNER_WORDS', 'pass --words: what the owner said');
  const cfg = readConfig(home);
  const item = known || loadItem(home, id);
  const { machineOf, reach, sendMail } = await import('./machines.mjs');
  const to = isPrimary(cfg) && !known ? machineOf(home, id) : item.machine;
  if (to !== cfg.machine) {
    if (!isPrimary(cfg)) throw codedError('NOT_PRIMARY', 'the owner answers on the primary machine');
    return { ...sendMail(home, to, { type: 'owner-ok', item: id, what, subject: expect, words }), note: reach(home, to) };
  }
  const gate = what === 'spec' ? 'spec' : what.startsWith('re-review:') ? what.slice(10) : 'commit';
  const rec = await locked(home, id, () => {
    const sub = subject(home, id, gate);
    if (sub !== expect) throw codedError('CHANGED', `it changed since the owner saw it (now ${sub}): show it again`);
    if (what === 'spec' && !status(home, id, 'spec').passed) throw codedError('REVIEW_FIRST', 'a fresh reviewer goes first; the owner sees only specs that passed');
    return add(home, id, { type: 'owner', what, by: 'owner', subject: sub, words });
  });
  if (what === 'spec' && loadItem(home, id).state === 'spec') await setState(home, id, 'building');
  return rec;
}
export const ownerApproved = (home, id, what, sub) => ownerSaid(records(home, id), what, sub);

/** What a shipped item merged, as the gates named it. Cleanup removes its branches, so they can't say any more. */
function shippedSubject(home, item) {
  if (item.state !== 'shipped') return undefined;
  const merges = actionsOf(home, item.id).filter((a) => a.action === 'merge'); const of = (r) => merges.find((a) => a.repo === r.name)?.sha;
  return item.repos.every(of) ? item.repos.map((r) => `${r.name}@${of(r)}`).join(',') : undefined;
}
/** Every gate, for showing. */
export function overview(home, id) {
  const item = loadItem(home, id); const shipped = shippedSubject(home, item);
  const gates = ['spec', ...(item.kind === 'bug' ? ['plan'] : []), 'commit', 'proof', ...(item.repos.length > 1 ? ['preview'] : [])];
  return Object.fromEntries(gates.map((g) => { const s = status(home, id, g, { at: ['spec', 'plan'].includes(g) ? undefined : shipped }); return [g, { passed: s.passed, why: s.why, subject: s.subject ?? s.record?.subject ?? null }]; }));
}

cli(import.meta.url, 'gates', async (argv) => {
  const { pos: [cmd, id, gate], flags } = parseArgs(argv);
  const home = str(flags.home); const by = str(flags.by); const verdict = str(flags.verdict);
  const findings = flags['findings-file'] ? readFileSync(str(flags['findings-file']), 'utf8') : str(flags.findings);
  if (cmd === 'check-spec') { const c = checkSpec(home, id); if (c.ok) { print('ok: the spec covers every repo rule and names its tests'); return 0; } for (const x of c.errors) print(`- ${x}`); return 1; }
  if (cmd === 'rule-files') { const it = loadItem(home, id); for (const r of it.repos) for (const [f, h] of Object.entries(ruleFiles(r, loadSetup(r.dir).setup))) print({ repo: r.name, file: f, sha256: h }); return 0; }
  if (cmd === 'request') { print(await request(home, id, gate, { by })); return 0; }
  if (cmd === 'review') { print(await review(home, id, gate, { by, verdict, findings, flags: list(flags.consequential) })); return 0; }
  if (cmd === 'decide') { print(await decide(home, id, gate, { by, verdict, findings })); return 0; }
  if (cmd === 'owner-ok') { print(await ownerOk(home, id, gate, { expect: str(flags.subject), words: str(flags.words) })); return 0; }
  if (cmd === 'status') {
    const far = (await import('./view.mjs')).remoteView(home, id);
    print(far ? { ...far.gates, ship: far.ship, mirror: far.mirror } : overview(home, id)); return 0;
  }
  console.error(`usage: gates.mjs check-spec|rule-files|status <item>
       gates.mjs request <item> plan|commit --by S
       gates.mjs review <item> spec|plan|commit --by S --verdict pass|fail --findings T | --findings-file F [--consequential "name,name"]
       gates.mjs decide <item> plan|commit --by S --verdict pass|fail [--findings T | --findings-file F]
       gates.mjs owner-ok <item> spec|ship|release:<name>|re-review:<gate> --subject <shown> --words "<the owner's words>"   (orchestrator only)`);
  return 2;
});
