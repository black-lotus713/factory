import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { approveSpec, breaks, buildIn, code, commit, GOOD, passCommit, put, sh, twoRepos, world, writeSpec } from './v2.mjs';

test('one item, two repos: from request to shipped, with every shortcut refused', async () => {
  const w = await world();
  try {
    const { T, home } = w; const { api, ui } = twoRepos(w, { releases: [{ name: 'staging', command: 'node -e "require(\'fs\').writeFileSync(process.env.OUT, process.env.FACTORY_COMMIT)"', owner: false }] });
    process.env.OUT = path.join(w.root, 'released');
    await T.item.createItem(home, 'cut', { title: 'Cancel <24h>', repos: ['api', 'ui'] });
    // No guard, no launch.
    await assert.rejects(T.launch.launch(home, 'cut', { role: 'coordinator', name: 'cut-coord', untrustedOk: true }), code('NO_GUARD'));
    T.install.installUserGuard({ home });
    await T.launch.launch(home, 'cut', { role: 'coordinator', name: 'cut-coord', untrustedOk: true });

    // The spec: refused while it skips a repo's rules or names a careless test.
    const spec = writeSpec(w, 'cut', { repo_rules: [] });
    assert.match(T.gates.checkSpec(home, 'cut').errors.join('\n'), /api: CLAUDE\.md is not accounted for[\s\S]*ui: AGENTS\.md is not accounted for/);
    await assert.rejects(T.gates.review(home, 'cut', 'spec', { by: 'cut-r', verdict: 'pass', findings: 'x' }), code('SPEC_REFUSED'));
    writeSpec(w, 'cut', { rules: [{ ...spec.rules[0], tests: [{ ...spec.rules[0].tests[0], level: 'e2e' }] }], core_flow: 'booking' });
    assert.match(T.gates.checkSpec(home, 'cut').errors.join('\n'), /needs a stated reason/);
    writeSpec(w, 'cut', { core_flow: 'booking' });
    assert.match(T.gates.checkSpec(home, 'cut').errors.join('\n'), /needs an end-to-end test/);
    writeSpec(w, 'cut');
    assert.deepEqual(T.gates.checkSpec(home, 'cut').errors, []);
    await assert.rejects(T.gates.ownerOk(home, 'cut', 'spec', { expect: T.gates.subject(home, 'cut', 'spec'), words: 'yes' }), code('REVIEW_FIRST'));
    await approveSpec(w, 'cut');
    // Editing the approved spec voids the approval; restoring the text restores nothing new to review.
    const f = path.join(T.item.itemDir(home, 'cut'), 'spec.md'); const text = readFileSync(f, 'utf8');
    writeFileSync(f, `${text}\nmore`); assert.equal(T.gates.specApproved(home, 'cut').ok, false); writeFileSync(f, text);
    assert.equal(T.gates.specApproved(home, 'cut').ok, true);

    const s = await buildIn(w, 'cut', 'api', GOOD.api); await buildIn(w, 'cut', 'ui', GOOD.ui);
    assert.ok(existsSync(path.join(s.trees.api, '.git')));
    await assert.rejects(T.act.merge(home, 'cut', { by: 'x', repo: 'api' }), code('NOT_PROVEN'));

    // Three different sessions at the commit gate, and a worker can't be one of the judges.
    const G = T.gates;
    await G.request(home, 'cut', 'commit', { by: 'cut-api' });
    await assert.rejects(G.review(home, 'cut', 'commit', { by: 'cut-api', verdict: 'pass', findings: 'x' }), code('SAME_SESSION'));
    await assert.rejects(G.review(home, 'cut', 'commit', { by: 'cut-ui', verdict: 'pass', findings: 'x' }), code('SAME_SESSION'));
    await assert.rejects(G.decide(home, 'cut', 'commit', { by: 'g', verdict: 'pass' }), code('NOT_REVIEWED'));
    await G.review(home, 'cut', 'commit', { by: 'rev', verdict: 'fail', findings: 'bad' });
    await assert.rejects(G.decide(home, 'cut', 'commit', { by: 'rev', verdict: 'pass' }), code('SAME_SESSION'));
    await assert.rejects(G.decide(home, 'cut', 'commit', { by: 'g', verdict: 'pass' }), code('REVIEW_FAILED'));
    await G.decide(home, 'cut', 'commit', { by: 'g', verdict: 'fail' });
    // Failed and unchanged: the owner. Changed: standing approval.
    await assert.rejects(G.request(home, 'cut', 'commit', { by: 'cut-api' }), code('REVIEW_NEEDS_OWNER'));
    await buildIn(w, 'cut', 'api', { 'note.txt': 'x' });

    const p = await passCommit(w, 'cut');
    assert.equal(p.verdict, 'pass', JSON.stringify(p));
    assert.equal(T.ship.decide(home, 'cut').action, 'ship');
    await assert.rejects(T.act.merge(home, 'cut', { by: 'tick', repo: 'ui' }), code('OUT_OF_ORDER'));

    // From here plain code finishes it.
    const log = await T.tick.tick(home);
    assert.ok(!log.some((l) => l.includes('FAILED')), log.join('\n'));
    assert.equal(T.item.loadItem(home, 'cut').state, 'shipped', log.join('\n'));
    assert.equal(sh(api.bare, 'show', 'main:limit.cjs'), GOOD.api['limit.cjs'].trim()); assert.equal(sh(ui.bare, 'show', 'main:show.cjs'), GOOD.ui['show.cjs'].trim());
    assert.equal(readFileSync(process.env.OUT, 'utf8'), sh(api.bare, 'rev-parse', 'main'));
    assert.ok((await T.act.release(home, 'cut', { by: 'tick', repo: 'api', name: 'staging' })).already);
    const html = readFileSync(path.join(home, 'swarm.html'), 'utf8'); assert.ok(!html.includes('Cancel <24h>') && html.includes('Cancel &lt;24h&gt;'));
  } finally { delete process.env.OUT; w.done(); }
});

test('proof: a test that checks nothing fails, and so does one that passes on the old code', async () => {
  const w = await world();
  try {
    const { T, home } = w; twoRepos(w); T.install.installUserGuard({ home });
    await T.item.createItem(home, 'p', { title: 'P', repos: ['api'] }); writeSpec(w, 'p'); await approveSpec(w, 'p');
    await buildIn(w, 'p', 'api', { ...GOOD.api, 'limit.test.cjs': "require('./limit.cjs');\n" }); breaks(w, 'p', 'r');
    const r = await T.proof.runProof(home, 'p', { by: 'r' });
    assert.equal(r.verdict, 'fail');
    assert.deepEqual(r.rules[0].checks.map((c) => [c.check, c.ok]), [['passes after', true], ['fails before', false], ['catches a break', false]]);
    await buildIn(w, 'p', 'api', { 'limit.test.cjs': GOOD.api['limit.test.cjs'] });
    assert.equal(T.gates.status(home, 'p', 'proof').stale, true);
    assert.equal((await T.proof.runProof(home, 'p', { by: 'r' })).verdict, 'pass');
    await assert.rejects(T.proof.runProof(home, 'p', { by: 'p-api' }), code('SAME_SESSION'));
    // A command that can't run is never taken for a failing test.
    writeSpec(w, 'p', { rules: [{ id: 'cutoff', text: 't', tests: [{ repo: 'api', level: 'unit', file: 'limit.test.cjs', command: 'no-such-program-x', existing: true }] }] }); await approveSpec(w, 'p');
    await assert.rejects(T.proof.runProof(home, 'p', { by: 'r' }), code('CANNOT_RUN'));
    assert.equal(sh(T.item.loadItem(home, 'p').repos[0].dir, 'worktree', 'list').split('\n').length, 2, 'scratch copies are gone');
  } finally { w.done(); }
});

test('bugs: no code before the plan passes; consequential and unshipped-by-itself need the owner', async () => {
  const w = await world();
  try {
    const { T, home } = w; twoRepos(w, { consequential: [{ name: 'payments', paths: ['pay*'] }], releases: [{ name: 'prod', command: 'node -e ""', owner: true }] }); T.install.installUserGuard({ home });
    await T.item.createItem(home, 'b', { title: 'B', kind: 'bug', repos: ['api'] }); writeSpec(w, 'b'); await approveSpec(w, 'b');
    await assert.rejects(buildIn(w, 'b', 'api', { ...GOOD.api, 'pay.cjs': 'module.exports = 2;\n' }), code('NOT_YET'));
    await assert.rejects(T.gates.request(home, 'b', 'commit', { by: 'b-api' }), code('PLAN_FIRST'));
    put(T.item.itemDir(home, 'b'), 'plan.md', 'cause');
    await T.gates.request(home, 'b', 'plan', { by: 'b-api' }); await T.gates.review(home, 'b', 'plan', { by: 'r', verdict: 'pass', findings: 'x' }); await T.gates.decide(home, 'b', 'plan', { by: 'g', verdict: 'pass' });
    await T.act.push(home, 'b', { by: 'b-api', repo: 'api' });
    await passCommit(w, 'b');
    const d = T.ship.decide(home, 'b'); assert.equal(d.action, 'owner'); assert.match(d.reasons[0], /payments/);
    await T.tick.tick(home); assert.equal(T.item.loadItem(home, 'b').state, 'building');
    assert.ok(T.news.unread(home).news.some((n) => n.kind === 'ship' && n.needs_you));
    T.news.markRead(home, 999); const asks = () => T.swarm.snapshot(home).needs_you.map((n) => n.kind); assert.deepEqual(asks(), ['ship'], 'read is not answered');
    await assert.rejects(T.gates.ownerOk(home, 'b', 'ship', { expect: 'api@old', words: 'go' }), code('CHANGED'));
    await T.gates.ownerOk(home, 'b', 'ship', { expect: d.subject, words: 'go' }); assert.deepEqual(asks(), []);
    // A standing approval never covers a consequential change's release.
    await T.approvals.addApproval(home, { action: 'release', repo: 'api', name: 'prod', words: 'go ahead', uses: 1, days: 7 });
    await T.tick.tick(home); assert.equal(T.item.loadItem(home, 'b').state, 'shipping');
    await T.gates.ownerOk(home, 'b', 'release:prod', { expect: d.subject, words: 'go' });
    await T.tick.tick(home); assert.equal(T.item.loadItem(home, 'b').state, 'shipped');
    assert.equal(T.approvals.listApprovals(home)[0].uses_left, 1);
  } finally { w.done(); }
});

test('push: only your own branch, clean, forward, and never the rules', async () => {
  const w = await world();
  try {
    const { T, home } = w; twoRepos(w); T.install.installUserGuard({ home });
    await T.item.createItem(home, 'q', { title: 'Q', repos: ['api'] }); writeSpec(w, 'q'); await approveSpec(w, 'q');
    const s = await buildIn(w, 'q', 'api', GOOD.api); const dir = s.trees.api;
    put(dir, 'loose.txt', 'x'); await assert.rejects(T.act.push(home, 'q', { by: 'q-api', repo: 'api' }), code('DIRTY'));
    sh(dir, 'clean', '-fdq'); put(dir, '.factory/setup.json', '{}'); commit(dir, 'sneaky');
    await assert.rejects(T.act.push(home, 'q', { by: 'q-api', repo: 'api' }), code('PROTECTED'));
    sh(dir, 'reset', '-q', '--hard', 'HEAD~1'); sh(dir, 'commit', '-q', '--amend', '-m', 'rewritten', '--date', '2020-01-01T00:00:00Z');
    await assert.rejects(T.act.push(home, 'q', { by: 'q-api', repo: 'api' }), code('NOT_FORWARD'));
    await assert.rejects(T.act.push(home, 'q', { by: 'someone', repo: 'api' }), code('NOT_A_WORKER'));
  } finally { w.done(); }
});

test('two items on the same lines are flagged; the second conflicts and goes back to its coordinator', async () => {
  const w = await world();
  try {
    const { T, home } = w; twoRepos(w); T.install.installUserGuard({ home });
    for (const id of ['one', 'two']) {
      await T.item.createItem(home, id, { title: id, repos: ['api'] }); writeSpec(w, id); await approveSpec(w, id);
      await T.launch.launch(home, id, { role: 'coordinator', name: `${id}-coord`, untrustedOk: true });
      await buildIn(w, id, 'api', { ...GOOD.api, 'pay.cjs': `module.exports = '${id}';\n` });
    }
    assert.ok(T.overlap.overlaps(home).some((o) => o.file === 'pay.cjs' && o.same_lines));
    await passCommit(w, 'one'); await T.tick.tick(home); assert.equal(T.item.loadItem(home, 'one').state, 'shipped');
    await passCommit(w, 'two');
    await T.tick.tick(home);
    const box = readFileSync(path.join(T.item.itemDir(home, 'two'), 'inbox', 'two-coord.jsonl'), 'utf8'); assert.match(box, /can't merge/);
    const n = box.split('\n').length; await T.tick.tick(home); assert.equal(readFileSync(path.join(T.item.itemDir(home, 'two'), 'inbox', 'two-coord.jsonl'), 'utf8').split('\n').length, n, 'told once');
  } finally { w.done(); }
});
