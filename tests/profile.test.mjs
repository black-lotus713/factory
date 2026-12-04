// The check, part 4: profiles and authority files (tools/profile.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { importTool, makeTmp, cleanup } from './helpers.mjs';

const prof = await importTool('profile.mjs');
const {
  validateProfile, classify, writeProfileVersion, loadProfile, verifyVersions,
  renderAuthority, validateAuthority, writeAuthorityVersion,
} = prof;

function goodProfile() {
  return {
    schema: 1,
    repo: 'some-repo',
    bindings: [
      { verb: 'deploy', target: 'staging app', category: 'J', scope: 'staging app only' },
      { verb: 'use', target: 'test-db:*', category: 'E', scope: 'one private database per session', lease: 'test-db' },
      { verb: 'run', target: 'unit tests', category: 'A', scope: 'own worktree' },
    ],
    resources: [
      { id: 'test-db', kind: 'exclusive', description: 'local postgres' },
      { id: 'heavy', kind: 'counted', slots: 2, max_hold_minutes: 60 },
    ],
    patrick_only: [
      { verb: 'push', target: 'main', category: 'K', reason: 'main branch' },
      { verb: 'call', target: 'payments api', category: 'L' },
    ],
    checks: [
      { name: 'test', command: 'node --test', heavy: false },
      { name: 'e2e', command: 'node e2e/run.mjs', heavy: true },
    ],
    role_grants: { worker: ['A', 'B', 'C'], integrator: ['A', 'B', 'C', 'D'] },
  };
}

test('classify: unmapped holds, patrick_only is recognised, bound is grantable, wildcard matches', async () => {
  const p = goodProfile();

  const unmapped = await classify(p, { verb: 'drop', target: 'production database' });
  assert.equal(unmapped.resolution, 'hold');
  assert.equal(unmapped.category, null);

  const po = await classify(p, { verb: 'push', target: 'main' });
  assert.equal(po.resolution, 'patrick_only');
  assert.equal(po.category, 'K');

  const bound = await classify(p, { verb: 'Deploy', target: '  Staging App' });
  assert.equal(bound.resolution, 'grantable');
  assert.equal(bound.category, 'J');

  const wild = await classify(p, { verb: 'use', target: 'test-db:foo' });
  assert.equal(wild.resolution, 'grantable');
  assert.equal(wild.category, 'E');
});

test('validateProfile: K/L/M can never be granted to sessions', async () => {
  const good = await validateProfile(goodProfile());
  assert.equal(good.ok, true, JSON.stringify(good.errors));

  const roleK = goodProfile();
  roleK.role_grants.worker.push('K');
  assert.equal((await validateProfile(roleK)).ok, false, 'role_grants with K');

  const bindM = goodProfile();
  bindM.bindings.push({ verb: 'edit', target: 'CLAUDE.md', category: 'M', scope: 'all' });
  assert.equal((await validateProfile(bindM)).ok, false, 'binding with M');

  const poA = goodProfile();
  poA.patrick_only.push({ verb: 'run', target: 'lint', category: 'A' });
  assert.equal((await validateProfile(poA)).ok, false, 'patrick_only with A');
});

test('authority files: K/L/M grants are refused and detected', async () => {
  const p = goodProfile();
  await assert.rejects(
    async () => renderAuthority(p, { effort: 'e1', version: 1, grants: { worker: ['A', 'L'] }, profile_version: 1 }),
    (err) => err.code === 'FORBIDDEN_GRANT',
  );

  const txt = await renderAuthority(p, { effort: 'e1', version: 1, grants: { worker: ['A', 'B'] }, profile_version: 1 });
  assert.equal(typeof txt, 'string');
  const ok = await validateAuthority(txt);
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));

  assert.ok(txt.includes('"A"'), 'grants rendered as JSON strings');
  const tampered = txt.replace(/"A"/g, '"M"');
  assert.equal((await validateAuthority(tampered)).ok, false);
});

test('profile versions are immutable; an edited -vN file is detected', async () => {
  const repo = await makeTmp('factory-profile-');
  try {
    const p1 = goodProfile();
    const w1 = await writeProfileVersion(repo, structuredClone(p1));
    assert.equal(w1.version, 1);

    const p2 = goodProfile();
    p2.bindings.push({ verb: 'run', target: 'lint', category: 'A', scope: 'own worktree' });
    const w2 = await writeProfileVersion(repo, structuredClone(p2));
    assert.equal(w2.version, 2);

    const fdir = path.join(repo, '.factory');
    assert.ok(existsSync(path.join(fdir, 'profile-v1.yaml')));
    assert.ok(existsSync(path.join(fdir, 'profile-v2.yaml')));

    const loaded = await loadProfile(repo);
    assert.equal(loaded.version, 2);
    assert.deepEqual(loaded.profile, { ...p2, version: 2 });

    assert.equal((await verifyVersions(fdir)).ok, true);

    appendFileSync(path.join(fdir, 'profile-v1.yaml'), '\n# quietly edited\n');
    const v = await verifyVersions(fdir);
    assert.equal(v.ok, false);
    assert.ok(v.edited.includes('profile-v1.yaml'), JSON.stringify(v.edited));

    await assert.rejects(async () => loadProfile(repo), (err) => err.code === 'VERSION_EDITED');
  } finally {
    await cleanup(repo);
  }
});

test('authority versions are immutable; an edited -vN file is detected', async () => {
  const effortDir = await makeTmp('factory-effort-');
  try {
    const txt = await renderAuthority(goodProfile(), {
      effort: 'e1', version: 1, grants: { worker: ['A', 'B'] }, profile_version: 1,
    });
    const w = await writeAuthorityVersion(effortDir, txt);
    assert.equal(w.version, 1);
    assert.ok(existsSync(path.join(effortDir, 'authority-v1.md')));
    assert.equal((await verifyVersions(effortDir)).ok, true);

    appendFileSync(path.join(effortDir, 'authority-v1.md'), '\nAlso allowed: everything.\n');
    const v = await verifyVersions(effortDir);
    assert.equal(v.ok, false);
    assert.ok(v.edited.includes('authority-v1.md'), JSON.stringify(v.edited));
  } finally {
    await cleanup(effortDir);
  }
});
