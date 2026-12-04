// The check, part 3: decisions (tools/decisions.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { importTool, makeTmp, cleanup, lines } from './helpers.mjs';

const decisions = await importTool('decisions.mjs');
const { signature, checkClear, record, lookup, resolve, readDecisions } = decisions;

const decisionsPath = (repo) => path.join(repo, '.factory', 'decisions.jsonl');
const fileLines = (repo) => (existsSync(decisionsPath(repo)) ? lines(readFileSync(decisionsPath(repo), 'utf8')) : []);

const clearAnswer = (extra = {}) => ({
  answer: 'allow', category: 'E', scope: 'compose service db only', duration: 'permanent', ...extra,
});

test('signature normalises verb and target', async () => {
  const a = await signature({ verb: 'Deploy', target: '  Staging   App ' });
  const b = await signature({ verb: 'deploy', target: 'staging app' });
  assert.equal(a, b);
  assert.equal(a, 'deploy staging app');
  assert.equal(await signature('  DEPLOY   staging  App '), 'deploy staging app');
});

test('checkClear: missing parts are listed and produce a follow-up', async () => {
  const r = await checkClear({ answer: 'allow', category: 'E' });
  assert.equal(r.clear, false);
  assert.ok(r.missing.includes('scope'));
  assert.ok(r.missing.includes('duration'));
  assert.ok(!r.missing.includes('answer'));
  assert.ok(!r.missing.includes('category'));
  assert.equal(typeof r.followup, 'string');
  assert.match(r.followup, /scope/i);
  assert.match(r.followup, /duration/i);
});

test('checkClear: invalid values count as missing', async () => {
  const r = await checkClear({ answer: 'allow', category: 'Z', scope: 'staging only', duration: 'a while' });
  assert.equal(r.clear, false);
  assert.ok(r.missing.includes('category'));
  assert.ok(r.missing.includes('duration'));
  assert.ok(!r.missing.includes('scope'));
  assert.ok(!r.missing.includes('answer'));
});

test('checkClear: a full answer is clear', async () => {
  const r = await checkClear(clearAnswer());
  assert.equal(r.clear, true);
  assert.deepEqual(r.missing, []);
  assert.equal(r.followup, null);
});

test('record rejects an unclear answer with a follow-up and appends nothing', async () => {
  const repo = await makeTmp('factory-decisions-');
  try {
    await assert.rejects(
      async () => record(repo, {
        signature: 'start postgres',
        question: 'May sessions start the postgres service?',
        answer: { answer: 'allow', category: 'E' },
        answered_by: 'patrick',
        profile_version: 1,
        effort: 'e1',
      }),
      (err) => {
        assert.equal(err.code, 'UNCLEAR_ANSWER');
        assert.equal(typeof err.followup, 'string');
        assert.ok(err.followup.length > 0);
        assert.ok(Array.isArray(err.missing) && err.missing.includes('scope'));
        return true;
      },
    );
    assert.equal(fileLines(repo).length, 0);
  } finally {
    await cleanup(repo);
  }
});

test('resolve never asks the same signature twice', async () => {
  const repo = await makeTmp('factory-decisions-');
  try {
    const calls = [];
    const ask = async (q) => { calls.push(q); return clearAnswer(); };
    const opts = { ask, effort: 'e1', answered_by: 'patrick', profile_version: 1 };

    const first = await resolve(repo, { signature: 'Start  Postgres', question: 'May sessions start postgres?' }, opts);
    assert.equal(first.source, 'patrick');
    assert.equal(first.asked, 1);

    const second = await resolve(repo, { signature: '  start POSTGRES ', question: 'May sessions start postgres?' }, opts);
    assert.equal(second.source, 'decisions');
    assert.equal(second.asked, 0);
    assert.equal(second.entry.category, 'E');

    assert.equal(calls.length, 1);
    assert.equal(fileLines(repo).length, 1);
    assert.equal((await readDecisions(repo)).length, 1);
  } finally {
    await cleanup(repo);
  }
});

test('resolve asks a follow-up for a vague answer until it is clear', async () => {
  const repo = await makeTmp('factory-decisions-');
  try {
    const replies = [{ answer: 'allow', category: 'E' }, clearAnswer()];
    const calls = [];
    const ask = async (q) => { calls.push(q); return replies.shift(); };

    const res = await resolve(
      repo,
      { signature: 'run docker compose up db', question: 'May sessions run the db container?' },
      { ask, effort: 'e1', answered_by: 'patrick', profile_version: 1 },
    );
    assert.equal(calls.length, 2);
    assert.equal(calls[0].kind, 'question');
    assert.equal(calls[1].kind, 'followup');
    assert.ok(calls[1].missing.includes('scope'));
    assert.ok(calls[1].missing.includes('duration'));
    assert.equal(res.source, 'patrick');
    assert.equal(res.asked, 2);

    const e = res.entry;
    assert.equal(e.answer, 'allow');
    assert.equal(e.category, 'E');
    assert.ok(e.scope && e.scope.length > 0);
    assert.equal(e.duration, 'permanent');
    assert.equal(e.answered_by, 'patrick');
    assert.equal(typeof e.answered_at, 'string');

    const all = await readDecisions(repo);
    assert.equal(all.length, 1, 'only the clear answer is recorded');
  } finally {
    await cleanup(repo);
  }
});

test('effort-scoped answers match only their effort; permanent ones match any', async () => {
  const repo = await makeTmp('factory-decisions-');
  try {
    await record(repo, {
      signature: 'run e2e suite',
      question: 'May sessions run the e2e suite?',
      answer: clearAnswer({ category: 'E', duration: 'effort' }),
      answered_by: 'patrick',
      profile_version: 1,
      effort: 'e1',
    });
    await record(repo, {
      signature: 'run lint',
      question: 'May sessions run lint?',
      answer: clearAnswer({ category: 'A', scope: 'own worktree', duration: 'permanent' }),
      answered_by: 'patrick',
      profile_version: 1,
      effort: 'e1',
    });

    assert.ok(await lookup(repo, 'run e2e suite', { effort: 'e1' }));
    assert.equal(await lookup(repo, 'run e2e suite', { effort: 'e2' }), null);

    const p1 = await lookup(repo, 'run lint', { effort: 'e1' });
    const p2 = await lookup(repo, 'run lint', { effort: 'e2' });
    assert.ok(p1);
    assert.ok(p2);
    assert.equal(p2.category, 'A');
    assert.equal(await lookup(repo, 'run something else', { effort: 'e1' }), null);
  } finally {
    await cleanup(repo);
  }
});
