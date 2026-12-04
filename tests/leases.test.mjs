// The check, part 2: machine-wide leases (tools/leases.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import {
  importTool, toolUrl, makeTmp, cleanup, writeScript, spawnNode, lines,
} from './helpers.mjs';

const leases = await importTool('leases.mjs');
const { request, release, reconcile, readLedger, readLedgerLog } = leases;

const holder = (session, effort = 'e1', repo = 'repo-a') => ({ session, effort, repo });

test('20 concurrent requests from 3 efforts never exceed 2 heavy slots', { timeout: 120000 }, async () => {
  const root = await makeTmp('factory-leases-');
  try {
    const home = path.join(root, 'home');
    const holding = path.join(root, 'holding');
    const violations = path.join(root, 'violations');
    mkdirSync(home);
    mkdirSync(holding);
    mkdirSync(violations);

    const childSrc = `
import { request, release } from ${JSON.stringify(toolUrl('leases.mjs'))};
import fs from 'node:fs';
import path from 'node:path';
const [home, holding, violations, session, effort] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const deadline = Date.now() + 60000;
let granted = false;
while (Date.now() < deadline) {
  const r = await request(home, {
    resource: 'heavy', kind: 'counted', slots: 2,
    holder: { session, effort, repo: 'repo-' + effort },
  });
  if (r && r.status === 'granted') { granted = true; break; }
  await sleep(5 + Math.random() * 25);
}
if (!granted) { console.error('never granted: ' + session); process.exit(2); }
const marker = path.join(holding, session);
fs.writeFileSync(marker, session);
const n = fs.readdirSync(holding).length;
if (n > 2) fs.writeFileSync(path.join(violations, session + '-' + Date.now()), String(n));
await sleep(30);
fs.unlinkSync(marker);
await release(home, { resource: 'heavy', session });
process.exit(0);
`;
    const script = await writeScript(root, 'heavy-child.mjs', childSrc);
    const efforts = ['effort-a', 'effort-b', 'effort-c'];
    const kids = [];
    for (let i = 0; i < 20; i++) {
      const effort = efforts[i % 3];
      kids.push(spawnNode(script, [home, holding, violations, `s-${effort}-${i}`, effort]));
    }
    const results = await Promise.all(kids.map((k) => k.done));
    results.forEach((r, i) => assert.equal(r.code, 0, `child ${i} exit ${r.code}: ${r.stderr}`));

    assert.deepEqual(readdirSync(violations), [], 'more than 2 holders at once');

    const ledger = await readLedger(home);
    const heavy = ledger.resources.heavy;
    assert.ok(heavy, 'heavy declared in ledger');
    assert.equal(heavy.holders.length, 0);
    assert.equal(heavy.queue.length, 0);

    const log = await readLedgerLog(home);
    const grants = log.filter((e) => e.kind === 'grant' && e.resource === 'heavy');
    assert.equal(grants.length, 20, 'exactly one grant per session');
    assert.equal(new Set(grants.map((g) => g.session)).size, 20);
  } finally {
    await cleanup(root);
  }
});

test('exclusive leases never double-grant under concurrency', { timeout: 120000 }, async () => {
  const root = await makeTmp('factory-leases-');
  try {
    const home = path.join(root, 'home');
    mkdirSync(home);
    const childSrc = `
import { request } from ${JSON.stringify(toolUrl('leases.mjs'))};
const [home, session] = process.argv.slice(2);
const r = await request(home, {
  resource: 'test-db', kind: 'exclusive',
  holder: { session, effort: 'effort-x', repo: 'repo-x' },
});
process.stdout.write('\\n' + JSON.stringify(r) + '\\n');
`;
    const script = await writeScript(root, 'excl-child.mjs', childSrc);
    const kids = Array.from({ length: 8 }, (_, i) => spawnNode(script, [home, `ex-${i}`]));
    const results = await Promise.all(kids.map((k) => k.done));
    const statuses = results.map((r, i) => {
      assert.equal(r.code, 0, `child ${i}: ${r.stderr}`);
      return JSON.parse(lines(r.stdout).at(-1)).status;
    });
    assert.equal(statuses.filter((s) => s === 'granted').length, 1, statuses.join(','));
    assert.equal(statuses.filter((s) => s === 'queued').length, 7, statuses.join(','));

    const ledger = await readLedger(home);
    assert.equal(ledger.resources['test-db'].holders.length, 1);
    assert.equal(ledger.resources['test-db'].queue.length, 7);
  } finally {
    await cleanup(root);
  }
});

test('re-request is idempotent; mismatched redeclaration throws RESOURCE_CONFLICT', async () => {
  const home = await makeTmp('factory-leases-');
  try {
    const a = await request(home, { resource: 'heavy', kind: 'counted', slots: 2, holder: holder('s1') });
    assert.equal(a.status, 'granted');
    const b = await request(home, { resource: 'heavy', kind: 'counted', slots: 2, holder: holder('s1') });
    assert.equal(b.status, 'granted');
    let ledger = await readLedger(home);
    assert.equal(ledger.resources.heavy.holders.length, 1);
    assert.equal(ledger.resources.heavy.queue.length, 0);

    await assert.rejects(
      async () => request(home, { resource: 'heavy', kind: 'counted', slots: 3, holder: holder('s2') }),
      (err) => err.code === 'RESOURCE_CONFLICT',
    );
    await assert.rejects(
      async () => request(home, { resource: 'heavy', kind: 'exclusive', holder: holder('s3') }),
      (err) => err.code === 'RESOURCE_CONFLICT',
    );
    ledger = await readLedger(home);
    assert.equal(ledger.resources.heavy.holders.length, 1);
    assert.equal(ledger.resources.heavy.slots, 2);
  } finally {
    await cleanup(home);
  }
});

test('a stale holder is revoked, logged, and the queue promoted', async () => {
  const home = await makeTmp('factory-leases-');
  try {
    const g = await request(home, { resource: 'stack', kind: 'exclusive', holder: holder('gone-session') });
    assert.equal(g.status, 'granted');
    const q = await request(home, { resource: 'stack', kind: 'exclusive', holder: holder('waiting-session', 'e2', 'repo-b') });
    assert.equal(q.status, 'queued');

    const agents = [{ name: 'waiting-session', status: 'running', state: 'working' }];
    const res = await reconcile(home, { agents, now: Date.now() });
    assert.ok(
      res.revoked.some((r) => r.session === 'gone-session' && r.resource === 'stack'),
      JSON.stringify(res.revoked),
    );

    const ledger = await readLedger(home);
    assert.deepEqual(ledger.resources.stack.holders.map((h) => h.session), ['waiting-session']);
    assert.equal(ledger.resources.stack.queue.length, 0);

    const log = await readLedgerLog(home);
    const rev = log.find((e) => e.kind === 'revoke' && e.session === 'gone-session');
    assert.ok(rev, 'revoke logged');
    assert.equal(rev.resource, 'stack');
    assert.equal(typeof rev.reason, 'string');
    assert.ok(rev.reason.length > 0);
  } finally {
    await cleanup(home);
  }
});

test('a blocked holder is revoked only after 15 minutes blocked', async () => {
  const home = await makeTmp('factory-leases-');
  try {
    const g = await request(home, { resource: 'stack', kind: 'exclusive', holder: holder('blocked-session') });
    assert.equal(g.status, 'granted');
    const agents = [{ name: 'blocked-session', status: 'running', state: 'blocked' }];

    const t0 = Date.now();
    const first = await reconcile(home, { agents, now: t0 });
    assert.ok(!first.revoked.some((r) => r.session === 'blocked-session'), 'not revoked at t0');
    let ledger = await readLedger(home);
    assert.deepEqual(ledger.resources.stack.holders.map((h) => h.session), ['blocked-session']);

    const later = await reconcile(home, { agents, now: t0 + 16 * 60 * 1000 });
    assert.ok(later.revoked.some((r) => r.session === 'blocked-session'), 'revoked after 16 minutes');
    ledger = await readLedger(home);
    assert.equal(ledger.resources.stack.holders.length, 0);
  } finally {
    await cleanup(home);
  }
});
