// The check, part 5: tuning / adopt on the sample repo (tools/adopt.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { importTool, makeTmp, cleanup, copyDir, lines, FIXTURES_DIR } from './helpers.mjs';

const { adopt } = await importTool('adopt.mjs');
const { loadProfile } = await importTool('profile.mjs');

const SAMPLE_REPO = path.join(FIXTURES_DIR, 'sample-repo');
const ANSWERS_FILE = path.join(FIXTURES_DIR, 'sample-answers.json');
const SECRET = 'sk_test_fixture_value_123';

async function freshCopy() {
  const root = await makeTmp('factory-tuning-');
  const repo = path.join(root, 'sample-repo');
  await copyDir(SAMPLE_REPO, repo);
  return { root, repo };
}

function allFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) out.push(...allFiles(p));
    else out.push(p);
  }
  return out;
}

test('adopt on the sample repo binds deploy to J, db to an E lease, external host to L', { timeout: 120000 }, async () => {
  const { root, repo } = await freshCopy();
  try {
    const res = await adopt(repo, { answersFile: ANSWERS_FILE, answered_by: 'scripted-test' });
    assert.equal(res.status, 'complete', JSON.stringify(res.unanswered));
    assert.equal(res.version, 1);

    const fdir = path.join(repo, '.factory');
    assert.ok(existsSync(path.join(fdir, 'profile-v1.yaml')));

    const { profile, version } = await loadProfile(repo);
    assert.equal(version, 1);

    // deploy -> J
    assert.ok(
      profile.bindings.some((b) => b.category === 'J' && /deploy/i.test(`${b.verb} ${b.target}`)),
      JSON.stringify(profile.bindings),
    );

    // database -> E with a lease on a declared resource
    const resourceIds = new Set(profile.resources.map((r) => r.id));
    assert.ok(
      profile.bindings.some((b) => b.category === 'E' && b.lease && resourceIds.has(b.lease)
        && /postgres|db/i.test(JSON.stringify(b))),
      JSON.stringify({ bindings: profile.bindings, resources: profile.resources }),
    );

    // external host -> L (never a session binding with L; validated elsewhere)
    assert.ok(
      [...profile.bindings, ...profile.patrick_only].some((e) => e.category === 'L'
        && JSON.stringify(e).includes('api.example-payments.test')),
      JSON.stringify({ bindings: profile.bindings, patrick_only: profile.patrick_only }),
    );

    // the deliberately vague postgres answer produced a follow-up
    assert.ok(
      res.followups.some((f) => /postgres|db/i.test(f.signature) && f.missing.includes('scope')),
      JSON.stringify(res.followups),
    );

    // every answer recorded, by the scripted answerer
    const decLines = lines(readFileSync(path.join(fdir, 'decisions.jsonl'), 'utf8')).map((l) => JSON.parse(l));
    assert.ok(decLines.length >= 4, `decisions: ${decLines.length}`);
    for (const d of decLines) assert.equal(d.answered_by, 'scripted-test');

    // never writes secret values
    const profileText = readFileSync(path.join(fdir, 'profile-v1.yaml'), 'utf8');
    assert.ok(!profileText.includes(SECRET), 'secret in profile');
    assert.ok(!readFileSync(path.join(fdir, 'decisions.jsonl'), 'utf8').includes(SECRET), 'secret in decisions');
    for (const f of allFiles(fdir)) {
      assert.ok(!readFileSync(f, 'utf8').includes(SECRET), `secret in ${f}`);
    }

    // re-run: nothing re-asked, no new version
    const again = await adopt(repo, { answers: { answered_by: 'scripted-test', replies: [] }, answered_by: 'scripted-test' });
    assert.equal(again.status, 'complete', JSON.stringify(again.unanswered));
    assert.equal(again.questions.length, 0);
    assert.equal(again.version, 1);
    assert.equal(existsSync(path.join(fdir, 'profile-v2.yaml')), false);
    assert.equal(lines(readFileSync(path.join(fdir, 'decisions.jsonl'), 'utf8')).length, decLines.length);
  } finally {
    await cleanup(root);
  }
});

test('adopt with unanswered questions is incomplete and writes no profile', { timeout: 120000 }, async () => {
  const { root, repo } = await freshCopy();
  try {
    const answers = {
      answered_by: 'scripted-test',
      replies: [
        {
          match: 'deploy',
          replies: [{ answer: 'allow', category: 'J', scope: 'staging only, via the deploy:staging script', duration: 'permanent' }],
        },
      ],
    };
    const res = await adopt(repo, { answers, answered_by: 'scripted-test' });
    assert.equal(res.status, 'incomplete');
    assert.ok(Array.isArray(res.unanswered) && res.unanswered.length > 0);
    assert.equal(existsSync(path.join(repo, '.factory', 'profile-v1.yaml')), false);
  } finally {
    await cleanup(root);
  }
});
