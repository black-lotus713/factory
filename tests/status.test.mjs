// The check, part 1: status helper (tools/status.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import {
  importTool, toolUrl, makeTmp, cleanup, writeScript, spawnNode, waitFor, sleep, lines,
} from './helpers.mjs';

const status = await importTool('status.mjs');
const { validateSnapshot, writeSnapshot, readSnapshot, updateStatus, answerNeed, readLog } = status;

const NAME = 'worker-1';

function validSnap(extra = {}) {
  return {
    schema: 1,
    session: { name: NAME, role: 'worker', parent: 'orchestrator' },
    work: { effort: 'e1' },
    authority: { file: 'authority-v1.md', categories: ['A', 'B', 'C'] },
    state: 'building',
    updated: new Date().toISOString(),
    needs: [],
    leases: [],
    gh_writes: [],
    ...extra,
  };
}

const snapPath = (dir) => path.join(dir, `${NAME}.json`);
const logPath = (dir) => path.join(dir, `${NAME}.log.jsonl`);
const rawLogLines = (dir) => (existsSync(logPath(dir)) ? lines(readFileSync(logPath(dir), 'utf8')) : []);

test('validateSnapshot accepts a valid snapshot', async () => {
  const r = await validateSnapshot(validSnap());
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.deepEqual(r.errors, []);
});

test('validateSnapshot rejects invalid snapshots', async () => {
  const missingState = validSnap();
  delete missingState.state;

  const unknownState = validSnap({ state: 'daydreaming' });

  const badNeed = validSnap({ needs: [{ question: 'may I?' }] });

  const noSessionName = validSnap();
  noSessionName.session = { role: 'worker', parent: 'orchestrator' };

  const holdsK = validSnap();
  holdsK.authority = { file: 'authority-v1.md', categories: ['A', 'K'] };

  const cases = { missingState, unknownState, badNeed, noSessionName, holdsK };
  for (const [label, snap] of Object.entries(cases)) {
    const r = await validateSnapshot(snap);
    assert.equal(r.ok, false, `${label} should be invalid`);
    assert.ok(Array.isArray(r.errors) && r.errors.length > 0, `${label} should report errors`);
  }
});

test('writeSnapshot on an invalid snapshot throws INVALID_SNAPSHOT and writes nothing', async () => {
  const dir = await makeTmp('factory-status-');
  try {
    const bad = validSnap({ state: 'daydreaming' });
    await assert.rejects(async () => writeSnapshot(dir, bad), (err) => {
      assert.equal(err.code, 'INVALID_SNAPSHOT');
      return true;
    });
    assert.equal(existsSync(snapPath(dir)), false, 'no snapshot file');
    assert.equal(existsSync(logPath(dir)), false, 'no log file');
  } finally {
    await cleanup(dir);
  }
});

test('every change appends exactly one log line', async () => {
  const dir = await makeTmp('factory-status-');
  try {
    await writeSnapshot(dir, validSnap({ state: 'launching' }));
    const states = ['planning', 'building', 'checking', 'waiting_resource', 'building', 'ready_for_integration'];
    for (const s of states) {
      await updateStatus(dir, NAME, { state: s, next_step: `next after ${s}` });
    }
    const N = 1 + states.length;
    assert.equal(rawLogLines(dir).length, N);
    const log = await readLog(dir, NAME);
    assert.equal(log.length, N);
    assert.equal(log.at(-1).state, 'ready_for_integration');
    const snap = await readSnapshot(dir, NAME);
    assert.equal(snap.state, 'ready_for_integration');
    assert.equal(snap.next_step, 'next after ready_for_integration');
  } finally {
    await cleanup(dir);
  }
});

test('answerNeed moves the need into one log line with answered_by', async () => {
  const dir = await makeTmp('factory-status-');
  try {
    const need = { id: 'n1', kind: 'decision', question: 'Use approach X or Y?' };
    const other = { id: 'n2', kind: 'env', question: 'Docker is down' };
    await writeSnapshot(dir, validSnap({ state: 'waiting_decision', needs: [need, other] }));
    assert.equal(rawLogLines(dir).length, 1);

    await answerNeed(dir, NAME, 'n1', { answer: 'Y', answered_by: 'patrick' });

    const snap = await readSnapshot(dir, NAME);
    assert.deepEqual(snap.needs.map((n) => n.id), ['n2']);
    assert.equal(rawLogLines(dir).length, 2, 'exactly one new log line');
    const last = (await readLog(dir, NAME)).at(-1);
    assert.equal(last.need.id, 'n1');
    assert.equal(last.need.question, need.question);
    assert.equal(last.answer, 'Y');
    assert.equal(last.answered_by, 'patrick');
    assert.equal(typeof last.answered_at, 'string');
    assert.ok(!Number.isNaN(Date.parse(last.answered_at)));
  } finally {
    await cleanup(dir);
  }
});

test('answerNeed without answered_by throws and writes nothing', async () => {
  const dir = await makeTmp('factory-status-');
  try {
    const need = { id: 'n1', kind: 'decision', question: 'Use approach X or Y?' };
    await writeSnapshot(dir, validSnap({ state: 'waiting_decision', needs: [need] }));
    const snapBefore = readFileSync(snapPath(dir), 'utf8');
    const logBefore = readFileSync(logPath(dir), 'utf8');

    await assert.rejects(async () => answerNeed(dir, NAME, 'n1', { answer: 'Y' }));

    assert.equal(readFileSync(snapPath(dir), 'utf8'), snapBefore);
    assert.equal(readFileSync(logPath(dir), 'utf8'), logBefore);
  } finally {
    await cleanup(dir);
  }
});

test('a killed write never leaves a half snapshot', { timeout: 180000 }, async () => {
  const root = await makeTmp('factory-status-kill-');
  try {
    const childSrc = `
import { writeSnapshot } from ${JSON.stringify(toolUrl('status.mjs'))};
const dir = process.argv[2];
const big = 'x'.repeat(2 * 1024 * 1024);
let i = 0;
for (;;) {
  i++;
  await writeSnapshot(dir, {
    schema: 1,
    session: { name: ${JSON.stringify(NAME)}, role: 'worker', parent: 'orchestrator' },
    work: { effort: 'e1' },
    authority: { file: 'authority-v1.md', categories: ['A'] },
    state: 'building',
    updated: new Date().toISOString(),
    needs: [],
    leases: [],
    gh_writes: [],
    last_action: 'write ' + i + ' ' + big,
  });
}
`;
    const script = await writeScript(root, 'writer-child.mjs', childSrc);
    const ROUNDS = 6;
    for (let round = 0; round < ROUNDS; round++) {
      const dir = path.join(root, `round-${round}`);
      mkdirSync(dir);
      const { child, done } = spawnNode(script, [dir]);
      try {
        await waitFor(() => existsSync(snapPath(dir)), { timeout: 60000, what: 'first snapshot' });
        await sleep(Math.floor(Math.random() * 150));
      } finally {
        child.kill('SIGKILL');
      }
      const res = await done;
      assert.notEqual(res.code, 0, `child should have been killed, stderr: ${res.stderr}`);

      const text = readFileSync(snapPath(dir), 'utf8');
      let snap;
      assert.doesNotThrow(() => { snap = JSON.parse(text); }, `round ${round}: snapshot must be whole JSON`);
      const v = await validateSnapshot(snap);
      assert.equal(v.ok, true, `round ${round}: ${JSON.stringify(v.errors)}`);
      await cleanup(dir);
    }
  } finally {
    await cleanup(root);
  }
});
