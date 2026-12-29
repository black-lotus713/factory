import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { approveSpec, code, twoRepos, world, writeSpec, put } from './v2.mjs';

test('the guard holds each role to its job and leaves the owner alone', async () => {
  const w = await world();
  try {
    const { T, home } = w; const { api } = twoRepos(w); T.install.installUserGuard({ home });
    await T.item.createItem(home, 'g', { title: 'G', repos: ['api'] }); writeSpec(w, 'g'); await approveSpec(w, 'g');
    const go = (role, name) => T.launch.launch(home, 'g', { role, name, parent: 'g-coord', repos: ['api'], untrustedOk: true });
    const wk = await go('worker', 'g-api'); const rv = await go('reviewer', 'g-rev'); const co = await go('coordinator', 'g-coord'); const he = await go('helper', 'g-help');
    const orch = await T.launch.attend(home);
    const as = (s) => ({ session_id: w.fake().agents.find((a) => a.name === s.name)?.sessionId, cwd: s.cwd || s.dir });
    const run = (s, command, tool_name = 'Bash') => T.guard.judge({ ...as(s), tool_name, tool_input: { command } }, { home });
    const write = (s, file_path) => T.guard.judge({ ...as(s), tool_name: 'Write', tool_input: { file_path } }, { home });
    const no = async (s, c, t) => { const r = await run(s, c, t); assert.ok(r.block, `should block for ${s.name}: ${c}`); };
    const yes = async (s, c, t) => { const r = await run(s, c, t); assert.ok(!r.block, `should allow for ${s.name}: ${c}: ${r.why}`); };

    for (const c of ['git push', 'git push origin HEAD:main', 'git -C /x push --force', 'git -c a=b push', 'cd x && git push', 'bash -c "git push"', 'g"i"t pu\\sh', 'git \\\n push', 'git.exe push',
      'git fetch . x:refs/remotes/origin/main', 'git fetch origin main:gate', 'git reset --hard HEAD~3', 'git clean -fdx', 'git remote set-url origin x', 'git config user.name x', 'git commit --no-verify -m x', 'gh pr merge 3', 'gh pr create -t x', 'gh api -X POST repos/a/b', 'gh api repos/a/b -f x=1', 'gh workflow run x', 'gh auth token',
      'az repos pr create', 'az pipelines run --name x', 'npm publish', 'npm --registry x publish', 'dotnet nuget push x', 'docker push x', 'kubectl get pods', 'terraform apply', 'ssh prod', 'ls; aws s3 ls', 'claude --bg x',
      `echo x >> ${home}/items/g/gates.jsonl`, `node -e "require('fs').writeFileSync('${home}/items/g/item.json','')"`, `rm -rf ${home}`, 'sed -i s/a/b/ .factory/setup.json', 'cp x .claude/settings.json',
      `node T/gates.mjs owner-ok g spec --subject x --words y`, 'node T/approvals.mjs add --action release', 'node T/launch.mjs g --role gate --name g-x', 'node T/gates.mjs review g commit --by g-rev --verdict pass', 'node T/gates.mjs request g commit', 'node T/act.mjs push g --repo api --by=other', 'node T/remote.mjs start g g-x --role helper', 'schtasks /delete /tn x', 'powershell -File T/autostart.ps1 remove', 'node T/autostart.mjs remove', 'systemctl --user stop factory-loop', 'node T/act.mjs merge g --repo api --by g-api', 'node T/act.mjs release g --repo api --name prod --by g-api']) await no(wk, c);
    await no(wk, 'git push', 'PowerShell');
    for (const c of ['git status', 'git commit -m "add limit"', 'git fetch origin', 'git merge origin/main', 'git log --oneline', 'npm test', 'grep -rn ssh src/', 'cat src/aws/client.js', 'gh pr view 3', 'gh api repos/a/b', 'node T/act.mjs push g --repo api --by g-api', 'echo hi > notes.txt', 'rm old.txt',
      `echo ok > ${home}/items/g/scratch/g-api/out.txt`, `node ${w.REPO_ROOT}/tools/status.mjs update --name g-api --dir ${home}/items/g/status --state building`, `node "${w.REPO_ROOT}/tools/slot.mjs" --name g-api -- npm test`]) await yes(wk, c);

    // Files: a worker writes its own copy, never the rules or anyone else's; a reviewer writes only its scratch.
    const T1 = wk.trees.api;
    assert.ok(!(await write(wk, path.join(T1, 'src', 'new.js'))).block); assert.ok(!(await write(wk, path.join(home, 'items/g/plan.md'))).block);
    for (const f of [path.join(T1, 'CLAUDE.md'), path.join(T1, '.factory/setup.json'), path.join(T1, '.git'), path.join(T1, '../../../item.json'), path.join(api.dir, 'limit.cjs'), path.join(home, 'items/g/spec.md'), path.join(w.REPO_ROOT, 'tools/guard.mjs')]) assert.ok((await write(wk, f)).block, f);
    assert.ok((await write(rv, path.join(rv.trees.api, 'limit.cjs'))).block); assert.ok(!(await write(rv, path.join(home, 'items/g/scratch/g-rev/findings.md'))).block);
    // Coordinators start sessions; helpers don't; the orchestrator does neither outside work nor edits.
    await yes(co, 'node T/launch.mjs g --role gate --name g-x --parent g-coord'); await no(he, 'node T/launch.mjs g --role worker --name g-y');
    await yes(he, 'node T/act.mjs comment g --repo api --by g-help --text-file x');
    const O = { ...orch, cwd: orch.dir };
    await no(O, 'node T/act.mjs comment g --repo api --by orchestrator --text-file x'); await yes(O, 'node T/gates.mjs owner-ok g spec --subject x --words "yes"'); await yes(O, 'node T/item.mjs create x --title y --repos api');
    assert.ok((await write(O, path.join(api.dir, 'x.js'))).block); assert.ok(!(await write(O, path.join(orch.dir, 'notes/today.md'))).block);
    assert.ok((await T.guard.judge({ ...as(wk), tool_name: 'mcp__github__create_pull_request', tool_input: {} }, { home })).block);

    // The owner's own session is never touched; an unregistered one inside the factory's folders is.
    assert.ok(!(await T.guard.judge({ session_id: 'ffffffff-1', cwd: api.dir, tool_name: 'Bash', tool_input: { command: 'git push' } }, { home })).block);
    mkdirSync(path.join(home, 'items/g/scratch/ghost'), { recursive: true });
    assert.ok((await T.guard.judge({ session_id: 'ffffffff-1', cwd: path.join(home, 'items/g/scratch/ghost'), tool_name: 'Bash', tool_input: { command: 'ls' } }, { home })).block);

    // As the real hook: denial JSON on stdout. Known before the session's id is, and closed when its record is broken.
    const hook = (input) => spawnSync(process.execPath, [path.join(w.REPO_ROOT, 'tools', 'guard.mjs'), '--home', home], { input: JSON.stringify(input), encoding: 'utf8' }).stdout;
    assert.equal(JSON.parse(hook({ cwd: T1, tool_name: 'Bash', tool_input: { command: 'git push' } })).hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(hook({ ...as(wk), tool_name: 'Bash', tool_input: { command: 'ls' } }), '');
    writeFileSync(path.join(home, 'items/g/sessions/g-api.json'), '{broken');
    assert.match(hook({ ...as(wk), tool_name: 'Bash', tool_input: { command: 'ls' } }), /deny/);
  } finally { w.done(); }
});

test('the guard installs beside existing hooks, once', async () => {
  const w = await world();
  try {
    const file = process.env.FACTORY_USER_SETTINGS; const mine = { model: 'x', hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'mine' }] }] } };
    writeFileSync(file, JSON.stringify(mine)); w.T.install.installUserGuard({ home: w.home });
    const s = JSON.parse(readFileSync(file, 'utf8')); assert.equal(s.model, 'x'); assert.equal(s.hooks.PreToolUse.length, 2); assert.equal(s.hooks.PreToolUse[0].hooks[0].command, 'mine');
    assert.equal(w.T.install.installUserGuard({ home: w.home }).changed, false); w.T.launch.assertGuard();
  } finally { w.done(); }
});

test('setup: strict by default, never grants K, L, or M, and an unread adapter does not run', async () => {
  const w = await world();
  try {
    const { T } = w; const base = { schema: 1, repo: 'r', approved_by: 'owner', approved_at: '2026-12-28', tests: { full: 'x' } };
    assert.equal(T.setup.normalizeSetup(base).shipping.mode, 'owner');
    for (const bad of [{ grants: { worker: ['K'] } }, { protected: [] }, { shipping: { mode: 'yolo' } }, { nonsense: 1 }, { approved_by: 'me' }, { guard: { deny: ['('] } }]) assert.throws(() => T.setup.normalizeSetup({ ...base, ...bad }), code('INVALID_SETUP'));
    const r = w.repo('odd', { 'a.txt': 'x', '.factory/adapter.mjs': 'export const prStatus = async () => ({ ok: 1 });\n' }, { platform: 'odd', tests: { full: 'x' } });
    await assert.rejects(T.setup.loadAdapter(r.dir, { home: w.home }), code('ADAPTER_NOT_APPROVED'));
    assert.throws(() => T.setup.approveAdapter(r.dir, { home: w.home, hash: 'nope' }), code('ADAPTER_CHANGED'));
    const { sha256 } = await import('../tools/lib/fsutil.mjs');
    T.setup.approveAdapter(r.dir, { home: w.home, hash: sha256('export const prStatus = async () => ({ ok: 1 });\n') });
    assert.deepEqual(await (await T.setup.loadAdapter(r.dir, { home: w.home })).prStatus(), { ok: 1 });

    // A forged setup on a local branch, or in the working copy, changes nothing.
    const { sh, commit } = await import('./v2.mjs'); sh(r.dir, 'checkout', '-q', '-b', 'staging'); put(r.dir, '.factory/setup.json', JSON.stringify({ ...base, shipping: { mode: 'auto' } })); commit(r.dir, 'forged');
    assert.equal(T.setup.loadSetup(r.dir).setup.shipping.mode, 'owner'); sh(r.dir, 'checkout', '-q', 'main');
    const q = T.interview.scan(r.dir); assert.ok(q.questions.length >= 8);
    put(w.root, 's.json', JSON.stringify({ ...base, repo: 'odd', platform: 'github' }));
    const wr = await T.interview.write(r.dir, { setupFile: path.join(w.root, 's.json'), push: true, home: w.home });
    assert.ok(wr.committed && wr.pushed); assert.equal(wr.branch, 'factory/adopt');
  } finally { w.done(); }
});
