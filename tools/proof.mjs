#!/usr/bin/env node
// Prove each rule of the spec by running its tests, not by coverage (D79). For every rule:
//   fails before    the test fails on the old code (skipped, and said so, for a test that already existed)
//   passes after    it passes on the new code
//   catches a break the reviewer's patch breaks the behaviour in a scratch copy, and some test of the rule fails
// and the full suite of every repo passes. A command that can't run at all is an error, never a failing test.
import { readdirSync } from 'node:fs';
import { cli, codedError, couldNotRun, existsSync, git, parseArgs, path, print, shell, str, tryGit } from './lib/common.mjs';
import { baseOf, heads, itemDir, loadItem, loadSession, subjectOf } from './item.mjs';
import { loadSetup } from './setup.mjs';
import { recordRun, specApproved, specData } from './gates.mjs';
import { dropTree, previewEnv, scratchTree } from './preview.mjs';
import { withSlot } from './slot.mjs';
import { homeDir } from './lib/common.mjs';

const patchName = (rule, repo) => `${rule}.${repo}.patch`;

export async function runProof(home, id, { by, breaks } = {}) {
  const item = loadItem(home, id);
  if (!by || loadSession(home, id, by)?.role === 'worker') throw codedError('SAME_SESSION', 'the proof is run by a reviewer, never by a worker of the item');
  const ap = specApproved(home, id);
  if (!ap.ok) throw codedError('SPEC_FIRST', ap.why);
  const spec = specData(home, id);
  const h = heads(item); const sub = subjectOf(item); const env = previewEnv(item, h);
  const dir = path.resolve(breaks || path.join(itemDir(home, id), 'scratch', by));
  const setups = Object.fromEntries(item.repos.map((r) => [r.name, loadSetup(r.dir).setup]));
  const patches = existsSync(dir) ? readdirSync(dir) : [];
  const missing = spec.rules.filter((rule) => !item.repos.some((r) => patches.includes(patchName(rule.id, r.name))));
  if (missing.length) throw codedError('NO_BREAK', `no break patch for ${missing.map((r) => r.id).join(', ')}: write <rule>.<repo>.patch in ${dir}, each breaking just that behaviour`);

  const made = [];
  const tree = (r, commit, label) => {
    const d = scratchTree(home, item, r, commit, label); made.push([r, d]);
    const s = setups[r.name];
    for (const cmd of [s.tests.prepare, label === 'old' ? null : Object.keys(env).length ? s.preview?.consume : null]) {
      if (!cmd) continue;
      const res = shell(cmd, { cwd: d, env });
      if (res.code !== 0) throw codedError('CANNOT_RUN', `${r.name}: ${cmd} failed: ${res.tail}`);
    }
    return d;
  };
  const test = (d, t) => {
    const res = shell(t.command, { cwd: d, env });
    if (couldNotRun(res)) throw codedError('CANNOT_RUN', `${t.repo}: ${t.command} could not run (exit ${res.code}): ${res.tail}`);
    return res;
  };
  const rules = []; const full = [];
  await withSlot(homeDir(home), `${id}-proof`, async () => {
    try {
      const by = Object.fromEntries(item.repos.map((r) => [r.name, r]));
      const fresh = {}; const old = {};
      for (const r of item.repos) fresh[r.name] = tree(r, h[r.name], 'new');
      for (const rule of spec.rules) {
        const out = { id: rule.id, checks: [] };
        const add = (check, ok, note) => out.checks.push({ check, ok, ...(note ? { note } : {}) });
        for (const t of rule.tests) {
          const r = by[t.repo];
          if (tryGit(r.dir, ['cat-file', '-e', `${h[t.repo]}:${t.file}`]).code !== 0) { add('the test exists', false, `${t.repo}: ${t.file} is not in the commit`); continue; }
          const after = test(fresh[t.repo], t);
          add('passes after', after.code === 0, after.code === 0 ? `${t.repo}: ${t.command}` : after.tail);
          if (t.existing) { add('fails before', true, 'skipped: the test already existed and covers behaviour that stays'); continue; }
          old[t.repo] ??= tree(r, baseOf(r, h[t.repo]), 'old');
          git(old[t.repo], ['checkout', '-q', h[t.repo], '--', t.file]);
          const before = test(old[t.repo], t);
          add('fails before', before.code !== 0, before.code === 0 ? 'the test passes without the change, so it does not prove it' : undefined);
        }
        // The break: applied to the new code, in any of the repos, never to a test.
        const broken = {};
        for (const r of item.repos) {
          const p = path.join(dir, patchName(rule.id, r.name));
          if (!existsSync(p)) continue;
          const files = git(r.dir, ['apply', '--numstat', p]).split('\n').map((l) => l.split('\t')[2]).filter(Boolean);
          if (files.some((f) => spec.rules.some((x) => x.tests.some((t) => t.repo === r.name && t.file === f)))) throw codedError('BAD_BREAK', `${path.basename(p)} changes a test: break the code, not the test`);
          const res = tryGit(fresh[r.name], ['apply', p]);
          if (res.code !== 0) throw codedError('BAD_BREAK', `${path.basename(p)} doesn't apply: ${res.err}`);
          broken[r.name] = p;
        }
        try {
          const caught = rule.tests.some((t) => test(fresh[t.repo], t).code !== 0);
          add('catches a break', caught, caught ? undefined : 'the behaviour was broken and every test still passed: nothing checks this rule');
        } finally {
          for (const [n, p] of Object.entries(broken)) git(fresh[n], ['apply', '-R', p]);
        }
        out.ok = out.checks.every((c) => c.ok);
        rules.push(out);
      }
      for (const r of item.repos) {
        const res = shell(setups[r.name].tests.full, { cwd: fresh[r.name], env });
        full.push({ repo: r.name, ok: res.code === 0, ...(res.code === 0 ? {} : { tail: res.tail }) });
      }
    } finally { for (const [r, d] of made) dropTree(r, d); }
  });
  const ok = rules.every((r) => r.ok) && full.every((f) => f.ok);
  return recordRun(home, id, { gate: 'proof', by, subject: sub, verdict: ok ? 'pass' : 'fail', rules, full });
}

cli(import.meta.url, 'proof', async (argv) => {
  const { pos: [id], flags } = parseArgs(argv);
  if (!id || !str(flags.by)) { console.error('usage: proof.mjs <item> --by S [--breaks <folder of <rule>.<repo>.patch files>] [--home H]'); return 2; }
  const r = await runProof(str(flags.home), id, { by: str(flags.by), breaks: str(flags.breaks) });
  print(r); return r.verdict === 'pass' ? 0 : 1;
});
