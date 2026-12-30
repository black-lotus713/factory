import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { approveSpec, buildIn, code, GOOD, passCommit, twoRepos, world, writeSpec } from './v2.mjs';

const json = (f) => JSON.parse(readFileSync(f, 'utf8'));
const started = async (w, id) => { const { T, home } = w; twoRepos(w); T.install.installUserGuard({ home }); await T.item.createItem(home, id, { title: 'X', repos: ['api'] }); writeSpec(w, id); await T.launch.launch(home, id, { role: 'coordinator', name: `${id}-coord`, untrustedOk: true }); return T.item.itemDir(home, id); };
const run = (w, tool, ...a) => spawnSync(process.execPath, [path.join(w.REPO_ROOT, 'tools', tool), ...a], { encoding: 'utf8', cwd: w.cwd });
const status = (w, dir, name, ...a) => { const r = run(w, 'status.mjs', ...a, '--name', name, '--dir', path.join(dir, 'status')); assert.equal(r.status, 0, r.stderr); };
const INIT = ['init', '--role', 'coordinator', '--parent', 'orchestrator', '--effort', 'x', '--authority', 'f', '--categories', 'C'];
const idle = (w) => w.setAgents((a) => { for (const x of a) if (x.status === 'busy') x.status = 'idle'; });

test('trust: a repo the owner has not trusted is named, and the start follows as soon as they do', async () => {
  const w = await world();
  try {
    const { T, home } = w; const { api } = twoRepos(w); T.install.installUserGuard({ home });
    const it = await T.item.createItem(home, 't', { title: 'T', repos: ['api'] });
    w.trust(w.root); // the parent folder of everything: enough for the home, not for a repo
    await assert.rejects(T.launch.launch(home, 't', { role: 'coordinator', name: 't-coord' }), (e) => code('NOT_TRUSTED')(e) && /[\\/]api, accept the trust prompt/.test(e.message));
    assert.match(run(w, 'machines.mjs', 'repo', 'api', api.dir).stdout, /accept the trust prompt/, 'said when the repo is registered');
    T.item.updateItem(home, 't', (x) => ({ ...x, taken: new Date().toISOString() })); await new Promise((r) => setTimeout(r, 200));
    const coords = () => w.fake().calls.filter((c) => c.includes('t-coord')).length;
    await T.tick.tick(home); await T.tick.tick(home); assert.equal(coords(), 0); assert.equal(T.news.unread(home).news.filter((n) => n.needs_you && /trust prompt/.test(n.text)).length, 1, 'told once');
    w.trust(w.root, api.dir); await T.tick.tick(home); assert.equal(coords(), 1, 'the next round, not ten minutes later');
    assert.equal(it.id, 't');
  } finally { w.done(); }
});

test('trust: the primary hears of it from every machine, and a move warns', async () => {
  const w = await world();
  try {
    const { T, home } = w; const { api } = twoRepos(w); const share = path.join(w.root, 'share'); mkdirSync(path.join(share, 'machines'), { recursive: true });
    const cfg = path.join(home, 'machine/config.json'); writeFileSync(cfg, JSON.stringify({ ...json(cfg), machine: 'desk', share, primary: 'desk' }));
    const it = await T.item.createItem(home, 'v', { title: 'V', repos: ['api'] }); T.machines.assign(home, it);
    const lap = (untrusted) => writeFileSync(path.join(share, 'machines/lap.json'), JSON.stringify({ machine: 'lap', at: new Date().toISOString(), items: [], untrusted }));
    w.trust(w.root); assert.deepEqual(T.machines.beat(home).untrusted.map((u) => u.repo).sort(), ['api', 'ui']);
    w.trust(...Object.values(json(cfg).repos)); assert.deepEqual(T.machines.beat(home).untrusted, []);
    lap([{ repo: 'api', dir: '/there/api' }]); await T.tick.tick(home); await T.tick.tick(home);
    assert.equal(T.news.unread(home).news.filter((n) => n.kind === 'untrusted' && n.needs_you && /lap.*api.*\/there\/api/.test(n.text)).length, 1);
    assert.match(T.machines.move(home, 'v', 'lap', { release: true }).warning, /on lap, open claude once in \/there\/api/); assert.ok(api.dir);
  } finally { w.done(); }
});

test('the orchestrator skill names the home in every command, and registers only in its own', async () => {
  const w = await world();
  try {
    const { T, home } = w; await T.launch.attend(home); const dir = path.join(home, 'orchestrator');
    const skill = readFileSync(path.join(dir, '.claude/skills/orchestrator/SKILL.md'), 'utf8'); const cmds = skill.match(/`node "[^`]+`/g).map((c) => c.replace(/<[^>]+>/g, 'x'));
    assert.ok(cmds.length > 10); for (const c of cmds) assert.ok(c.endsWith(` --home "${home.replace(/\\/g, '/')}"\``), c);
    // The guard still sees what each command is.
    const me = { kind: 'orchestrator', name: 'orchestrator', role: 'orchestrator', dir, home }; for (const c of cmds.filter((x) => !/autostart/.test(x))) assert.equal(T.guard.checkCommand(c.slice(1, -1), me, { home }), null, c);
    assert.ok(T.guard.checkCommand(`node T/remote.mjs close x --words "y" --home "${home}"`, { ...me, role: 'coordinator' }, { home }));
    const other = path.join(w.root, 'other'); mkdirSync(other); process.env.FACTORY_HOME = other; w.cwd = dir;
    const r = run(w, 'launch.mjs', '--attend'); assert.equal(r.status, 1); assert.match(r.stderr, /WRONG_HOME/); assert.equal(w.existsSync(path.join(other, 'orchestrator')), false);
    assert.equal(run(w, 'launch.mjs', '--attend', '--home', home).status, 0);
  } finally { w.done(); }
});

test('waking: progress is free, wakes that lead to nothing are limited', async () => {
  const w = await world();
  try {
    const { T, home } = w; const dir = await started(w, 'p'); status(w, dir, 'p-coord', ...INIT); const wake = () => { idle(w); return T.wake.wake(home, 'p', 'p-coord'); };
    const file = path.join(dir, 'status/p-coord.json'); const s = json(file);
    for (let i = 0; i < 9; i++) { assert.equal(wake().woken, true, `wake ${i}`); writeFileSync(file, JSON.stringify({ ...s, updated: new Date(Date.now() + i * 1000).toISOString() })); }
    for (let i = 0; i < 6; i++) assert.equal(wake().woken, true, `idle wake ${i}`);
    const no = wake(); assert.equal(no.stuck, true); assert.match(no.why, /6 times in an hour and did nothing: next try after \d\d:\d\d UTC/);
    const log = path.join(dir, 'wakes.jsonl'); writeFileSync(log, Array.from({ length: 30 }, (_, i) => JSON.stringify({ at: new Date().toISOString(), name: 'p-coord', mark: `m${i}` })).join('\n') + '\n');
    assert.match(wake().why, /30 times in an hour: next/);
  } finally { w.done(); }
});

test('waking: a session carried on as a copy is followed; one that already finished counts', async () => {
  const w = await world();
  try {
    const { T, home } = w; const dir = await started(w, 'c'); const check = (ref, o) => T.agents.checkSession(ref, { ...o, waitS: 0 }); const wake = () => { idle(w); return T.wake.wake(home, 'c', 'c-coord', { check }); };
    const first = T.item.loadSession(home, 'c', 'c-coord').id; const last = () => w.fake().calls.filter((x) => x.includes('--resume')).at(-1).join(' ');
    // Found in the listing when the output doesn't name it.
    w.copyNext('silent'); const a = wake(); assert.equal(a.woken, true); assert.ok(a.copy_of.startsWith(first)); const s = T.item.loadSession(home, 'c', 'c-coord'); assert.equal(s.id, a.id); assert.deepEqual(s.was, [first]);
    assert.equal(wake().id, a.id); assert.ok(last().includes(a.id), 'the next wake goes to the copy');
    // Named in the output.
    w.copyNext('said'); const b = wake(); assert.notEqual(b.id, a.id); assert.equal(T.item.loadSession(home, 'c', 'c-coord').was.length, 2);
    // Gone before anyone looked: it counts only if it wrote something after the wake.
    const gone = (wrote) => () => { if (wrote) status(w, dir, 'c-coord', ...INIT); return { ok: false, health: 'gone', reason: 'listed status -' }; };
    idle(w); assert.throws(() => T.wake.wake(home, 'c', 'c-coord', { check: gone(false) }), code('NOT_ALIVE'));
    idle(w); assert.equal(T.wake.wake(home, 'c', 'c-coord', { check: gone(true) }).woken, true);
  } finally { w.done(); }
});

test('a question closes when its answer is read, and is not asked again', async () => {
  const w = await world();
  try {
    const { T, home } = w; const dir = await started(w, 'q'); status(w, dir, 'q-coord', ...INIT); status(w, dir, 'q-coord', 'need', 'decision', '--question', 'Which limit?'); status(w, dir, 'q-coord', 'need', 'decision', '--question', 'Which colour?');
    const needs = () => json(path.join(dir, 'status/q-coord.json')).needs; const [one, two] = needs();
    await T.remote.perform(home, { do: 'say', item: 'q', name: 'q-coord', ref: one.id, text: '24 hours' }); assert.equal(needs().length, 2, 'sent is not read');
    T.inbox.ack(dir, 'q-coord', 1, { as: 'q-coord' }); assert.deepEqual(needs().map((n) => n.id), [two.id]);
    status(w, dir, 'q-coord', 'update', '--last', 'x'); await T.tick.tick(home); const said = T.news.unread(home).news.filter((n) => n.kind === 'session').map((n) => n.text).join(); assert.match(said, /colour/); assert.doesNotMatch(said, /limit/);
  } finally { w.done(); }
});

test('close: ends the item and every session of it, and nothing carries on', async () => {
  const w = await world();
  try {
    const { T, home } = w; const dir = await started(w, 'z'); await approveSpec(w, 'z'); await buildIn(w, 'z', 'api', GOOD.api); await passCommit(w, 'z'); const main = () => spawnSync('git', ['ls-remote', 'origin', 'refs/heads/main'], { cwd: path.join(w.root, 'api'), encoding: 'utf8' }).stdout;
    // A copy nobody registered, and a session of another item.
    w.setAgents((a) => { a.push({ sessionId: 'dddddddd-0000-4000-8000-000000000000', name: 'stray', status: 'idle', cwd: path.join(dir, 'scratch/z-coord') }, { sessionId: 'eeeeeeee-0000-4000-8000-000000000000', name: 'mine', status: 'idle', cwd: w.root }); });
    await assert.rejects(T.remote.steer(home, { do: 'close', item: 'z' }), code('NO_WORDS')); const was = main();
    const { done } = await T.remote.steer(home, { do: 'close', item: 'z', words: 'stop it' }); assert.match(done.text, /^closed; stopped .*z-coord.*z-api.*stray|^closed; stopped/); assert.equal(done.needs_you, false);
    assert.deepEqual(w.fake().agents.map((a) => `${a.name} ${a.status}`).sort(), ['mine idle', 'stray stopped', 'z-api stopped', 'z-coord stopped']);
    await T.tick.tick(home); assert.equal(main(), was, 'proven, and still not merged'); assert.equal(T.item.loadItem(home, 'z').state, 'closed');
    assert.equal(T.wake.wake(home, 'z', 'z-coord').woken, false); await assert.rejects(T.launch.launch(home, 'z', { role: 'helper', name: 'z-h', untrustedOk: true }), code('CLOSED')); await assert.rejects(T.act.merge(home, 'z', { by: 'tick', repo: 'api' }), code('CLOSED'));
    assert.match((await T.remote.steer(home, { do: 'close', item: 'z', words: 'stop it' })).done.text, /already closed; no session was running/);
    // One that got there first says so.
    await T.item.createItem(home, 'y', { title: 'Y', repos: ['api'] }); await T.item.setState(home, 'y', 'shipped'); const late = (await T.remote.steer(home, { do: 'close', item: 'y', words: 'stop' })).done; assert.match(late.text, /already shipped/); assert.equal(late.needs_you, true); assert.equal(T.item.loadItem(home, 'y').state, 'shipped');
  } finally { w.done(); }
});

test('close: reaches an item on another machine, and a plain state change there is refused', async () => {
  const w = await world();
  try {
    const { T, home } = w; const { api } = twoRepos(w); T.install.installUserGuard({ home }); const share = path.join(w.root, 'share'); mkdirSync(path.join(share, 'machines'), { recursive: true });
    const set = (h, machine, repos) => { mkdirSync(path.join(h, 'machine'), { recursive: true }); writeFileSync(path.join(h, 'machine/config.json'), JSON.stringify({ machine, share, primary: 'desk', repos })); T.machines.beat(h); };
    const home2 = path.join(w.root, 'home2'); set(home, 'desk', { api: api.dir }); set(home2, 'lap', { api: api.dir });
    const it = await T.item.createItem(home, 'r', { title: 'R', repos: ['api'], machine: 'lap' }); T.machines.assign(home, it);
    // Closed before the other machine ever saw it: it never starts there.
    assert.equal((await T.remote.steer(home, { do: 'close', item: 'r', words: 'never mind' })).sent, 'lap');
    const no = run(w, 'item.mjs', 'state', 'r', 'closed', '--home', home); assert.equal(no.status, 1); assert.match(no.stderr, /OTHER_MACHINE.*remote\.mjs close r/);
    let starts = 0; await T.tick.tick(home2, { launchSession: async () => { starts++; } }); assert.equal(starts, 0); assert.equal(T.item.loadItem(home2, 'r').state, 'closed');
    await T.tick.tick(home); assert.ok(T.news.unread(home).news.some((n) => n.machine === 'lap' && n.item === 'r' && /^closed; no session was running/.test(n.text)));
  } finally { w.done(); }
});
