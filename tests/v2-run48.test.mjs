// What the first 48-hour item found: one test, or a few, per gap.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { importTool } from './helpers.mjs';
import { approveSpec, buildIn, GOOD, passCommit, put, twoRepos, world, writeSpec } from './v2.mjs';

const json = (f) => JSON.parse(readFileSync(f, 'utf8')); const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
const run = (w, tool, ...a) => spawnSync(process.execPath, [path.join(w.REPO_ROOT, 'tools', tool), ...a], { encoding: 'utf8' });
const quiet = { checks: async () => [], launchSession: async () => ({}), wakeSession: () => ({ woken: true }) };
/** Two machines on one shared folder: `home` is desk, the primary, and `home2` is lap. */
function twoMachines(w, opts) {
  const { T, home } = w; const { api } = twoRepos(w, opts); T.install.installUserGuard({ home }); const share = path.join(w.root, 'share'); mkdirSync(path.join(share, 'machines'), { recursive: true });
  const home2 = path.join(w.root, 'home2');
  for (const [h, machine] of [[home, 'desk'], [home2, 'lap']]) { put(h, 'machine/config.json', JSON.stringify({ machine, share, primary: 'desk', repos: { api: api.dir } })); T.machines.beat(h); }
  const heard = (min) => { const f = path.join(share, 'machines/lap.json'); writeFileSync(f, JSON.stringify({ ...json(f), at: ago(min) })); };
  return { api, share, home2, heard };
}

test('guard: words and signs in a quoted value are text, and quotes hide nothing the shell would run', async () => {
  const { checkCommand } = await importTool('guard.mjs');
  const home = process.platform === 'win32' ? 'C:/fh' : '/fh'; const me = { kind: 'item', name: 'g-gate', role: 'gate', dir: path.join(home, 'items/g'), home, session: { trees: {} } };
  const T = `node ${home}/f/tools`; const decide = `${T}/gates.mjs decide g commit --by g-gate --verdict pass --home ${home}`;
  const why = (c, shell) => checkCommand(c, me, { home, shell }); const ok = (c, ...shells) => { for (const s of shells) assert.equal(why(c, s), null, `${s}: ${c}`); }; const no = (c, ...shells) => { for (const s of shells) assert.match(why(c, s) ?? 'allowed', /change only through its tools/, `${s}: ${c}`); };
  const both = ['Bash', 'PowerShell', undefined];
  const said = 'I move the cutoff; a copy of it fails when hours >= 24 & x | y (see item.json), cost $5, {a}'; ok(`${decide} --findings "${said}"`, ...both); ok(`${decide} --findings '${said}'`, ...both); ok(`${decide} --findings "two\nlines, touch none"`, ...both);
  ok(`${decide} --findings 'it costs \`x\` and $(y), rm nothing'`, 'Bash', 'PowerShell');
  ok(`${decide} --findings "say \\"move; copy\\" > x"`, 'Bash'); ok(`${decide} \\\n --findings "rm; x"`, 'Bash'); ok(`${decide} \`\n --findings "rm; x"`, 'PowerShell'); ok(`${decide} --findings "it’s > a copy"`, 'Bash');
  const rec = `${home}/items/g/gates.jsonl`;
  for (const end of [`--findings "$(rm ${rec})"`, `--findings "\`rm ${rec}\`"`, `--findings \`rm ${rec}\``, `--findings "\${x:-$(rm ${rec})}"`, `--findings "x"; rm ${rec}`, `--findings "x" && rm ${rec}`, `--findings "x" | tee ${rec}`, `--findings "x" > ${rec}`, `--findings "x">>${rec}`, `--findings 'x'\nrm ${rec}`, `--findings x\r\nrm ${rec}`,
    `--findings "x" & rm ${rec}`, `--findings (rm ${rec})`, `--findings "open ; rm ${rec}`, `# '\nrm ${rec}\n#'`]) no(`${decide} ${end}`, ...both);
  // Each shell ends a quote in its own place.
  no(`${decide} --findings "a\\"; rm ${rec} #"`, 'PowerShell', undefined); no(`${decide} --findings 'a\\'; rm ${rec} #'`, 'Bash', undefined); no(`${decide} --findings $'a\\'; rm ${rec} #'`, 'Bash'); no(`${decide} --findings \\"; rm ${rec} \\"`, 'Bash');
  no(`${decide} --findings 'it’; rm ${rec} #'`, 'PowerShell', undefined); no(`${decide} --findings "a"# '\nrm ${rec}\n#'`, 'PowerShell'); no(`${decide} --findings \\\r\n rm ${rec}`, 'Bash'); no(`${decide} --% " \nrm ${rec} "`, 'PowerShell');
  no(`node -e "require('${home}/f/tools/x.mjs')"`, ...both); no(`FOO=1 rm ${rec}`, ...both);
  for (const b of ['gate', 'reviewer', 'spec-reviewer']) assert.doesNotMatch(readFileSync(new URL(`../briefs/items/${b}.md`, import.meta.url), 'utf8'), /--findings[ "]/, `${b}: findings go in a file`);
  assert.match(why(`${decide.replace('--by g-gate', '--by g-rev')} --findings "move; x"`, 'Bash'), /sign only as yourself/);
});

test('check: a healthy machine passes, and each thing that is missing has its own message and fix', async () => {
  const w = await world();
  try {
    const { T, home } = w; const { api, share, home2 } = twoMachines(w); const { checkMachine, report } = await importTool('check.mjs'); w.trust(w.root, api.dir);
    const run1 = (o = {}) => (file, args) => { const k = args.includes('--help') ? 'help' : args[0] === 'api' ? 'auth' : 'node'; return { ok: !(k in o) || k === 'help', out: o[k] ?? { help: '--paginate --slurp', auth: '', node: 'v24.1.0' }[k] }; };
    const good = { platform: 'linux', searchPath: 'p', find: (n) => `/bin/${n}`, run: run1(), setupOf: () => ({ platform: 'github' }), running: () => ({ pid: 7 }), installed: () => true, lingers: () => true };
    const go = async (deps) => { const said = []; const all = await checkMachine(home2, { ...good, ...deps }); const code = report(all, (l) => said.push(l)); return { code, said: said.join('\n'), bad: all.filter((c) => !c.ok).map((c) => c.name) }; };
    const ok = await go({}); assert.deepEqual(ok.bad, []); assert.equal(ok.code, 0); assert.match(ok.said, /all \d+ passed/);
    const without = (x) => ({ find: (n) => (n === x ? null : `/bin/${n}`) });
    for (const [deps, name, fix] of [[without('node'), 'node', /install Node 24/], [{ run: run1({ node: 'v18.2.0' }) }, 'node', /version 18, and the factory needs 24/], [without('git'), 'git', /install git/], [without('claude'), 'claude', /install Claude Code/], [without('gh'), 'gh', /install the GitHub CLI/],
      [{ run: run1({ help: 'old' }) }, 'gh version', /2\.48 or newer/], [{ run: run1({ auth: 'HTTP 401: Bad credentials' }) }, 'gh sign-in for api', /HTTP 401[\s\S]*gh auth login/], [{ setupOf: () => { throw new Error('no setup'); } }, 'setup of api', /git fetch in/],
      [{ installed: () => false }, 'loop installed', /autostart\.mjs" install/], [{ running: () => null }, 'loop running', /autostart\.mjs" status/], [{ lingers: () => false }, 'lingering', /loginctl enable-linger/]]) {
      const r = await go(deps); assert.deepEqual(r.bad, [name]); assert.equal(r.code, 1); assert.match(r.said.split('FAIL')[1], fix);
    }
    // gh matters only where a repo uses GitHub.
    assert.deepEqual((await go({ ...without('gh'), setupOf: () => ({ platform: 'odd' }) })).bad, []);
    w.trust(w.root); let r = await go({}); assert.deepEqual(r.bad, ['trust for api']); assert.match(r.said, /accept the trust prompt/); w.trust(w.root, api.dir);
    const desk = path.join(share, 'machines/desk.json'); const was = readFileSync(desk, 'utf8'); writeFileSync(desk, JSON.stringify({ ...JSON.parse(was), at: ago(40) })); r = await go({}); assert.deepEqual(r.bad, ['primary']); assert.match(r.said, /40 minutes ago[\s\S]*as a service/); writeFileSync(desk, was);
    const cfg = path.join(home2, 'machine/config.json'); const c = json(cfg); writeFileSync(cfg, JSON.stringify({ ...c, repos: { api: path.join(w.root, 'nowhere') } })); assert.deepEqual((await go({})).bad, ['repo api']);
    writeFileSync(cfg, JSON.stringify({ ...c, repos: {} })); assert.deepEqual((await go({})).bad, ['repos']); writeFileSync(cfg, JSON.stringify(c));
    const mine = process.env.FACTORY_USER_SETTINGS; process.env.FACTORY_USER_SETTINGS = path.join(w.root, 'none.json'); r = await go({}); assert.deepEqual(r.bad, ['guard']); assert.match(r.said, /install\.mjs" --user-guard/); process.env.FACTORY_USER_SETTINGS = mine;
    // For real, with no loop here: it says so, as a command.
    const real = run(w, 'machines.mjs', 'check', '--home', home2); assert.equal(real.status, 1, real.stderr); assert.match(real.stdout, /pass {2}git: .*git/); assert.match(real.stdout, /FAIL {2}loop running/); assert.match(readFileSync(path.join(w.REPO_ROOT, 'tools/join.mjs'), 'utf8'), /7\. \$\{t\('machines\.mjs'\)\} check/);
    // The loop says it too, once, and says when it is fine again.
    let fine = false; const checks = async () => [{ name: 'gh', ok: fine, why: 'gh is gone', fix: 'get gh' }]; const again = () => put(home, 'machine/checks.json', '{}'); const news = () => T.news.unread(home).news.filter((n) => /gh/.test(n.text));
    await T.tick.tick(home, { ...quiet, checks }); again(); await T.tick.tick(home, { ...quiet, checks }); assert.equal(news().length, 1); assert.ok(news()[0].needs_you); assert.match(news()[0].text, /gh is gone\. To fix it: get gh/);
    fine = true; again(); await T.tick.tick(home, { ...quiet, checks }); assert.match(news()[1].text, /gh is fine again/); assert.equal(news().length, 2);
  } finally { w.done(); }
});

test('troubles: one start, spaced reminders, one "working again", and nothing that was never tried counts as working', async () => {
  const w = await world();
  try {
    const { T, home } = w; twoRepos(w); T.install.installUserGuard({ home }); await T.item.createItem(home, 't', { title: 'T', repos: ['api'] }); await T.launch.launch(home, 't', { role: 'coordinator', name: 't-coord', untrustedOk: true });
    let why = 'HTTP 401'; const go = async (n = 1) => { for (let i = 0; i < n; i++) await T.tick.tick(home, { ...quiet, listing: () => { if (why) throw new Error(why); return '[]'; } }); };
    const said = () => T.news.allNews(home).filter((n) => ['trouble', 'cleared'].includes(n.kind)).map((n) => `${n.needs_you ? '! ' : ''}${n.text}`); const file = path.join(home, 'machine/troubles.json');
    const age = (min) => { const all = json(file); for (const t of Object.values(all)) { t.since = ago(min); for (const k of Object.keys(t.told)) t.told[k] = ago(min); } writeFileSync(file, JSON.stringify(all)); };
    await go(4); assert.deepEqual(said(), ['! sessions: HTTP 401']); assert.match(readFileSync(path.join(home, 'swarm.html'), 'utf8'), /Failing now[\s\S]*sessions: HTTP 401/);
    age(60); await go(2); assert.equal(said().length, 1, 'not yet'); age(300); await go(3); assert.deepEqual(said().slice(1), ['! still, after 5 hours: sessions: HTTP 401']);
    why = 'gh is gone'; await go(2); assert.deepEqual(said().slice(2), ['! sessions: gh is gone']);
    // One good round in between is not the end of it.
    why = null; await go(1); why = 'HTTP 401'; await go(1); assert.equal(said().length, 3); why = null; await go(5); assert.deepEqual(said().slice(3), ['sessions is working again (after 5 hours)']); assert.deepEqual(json(file), {}); assert.doesNotMatch(readFileSync(path.join(home, 'swarm.html'), 'utf8'), /Failing now/);

    // A start that waits for its next try, and a failed release nobody repeats, are still failing.
    await T.item.createItem(home, 's', { title: 'S', repos: ['api'] }); await T.item.updateItem(home, 's', (x) => ({ ...x, taken: ago(0) })); const broken = { ...quiet, launchSession: async () => { throw new Error('no start'); } };
    for (let i = 0; i < 5; i++) await T.tick.tick(home, broken); assert.deepEqual(said().slice(4), ['! coordinator: no start']);
    await T.item.setState(home, 's', 'closed'); await T.tick.tick(home, broken); assert.deepEqual(json(file), {}, 'a closed item has no troubles'); assert.equal(said().length, 5);
  } finally { w.done(); }
});

test('troubles: a failed release stays one until someone looks', async () => {
  const w = await world();
  try {
    const { T, home } = w; twoRepos(w, { releases: [{ name: 'prod', command: 'node -e "process.exit(3)"', owner: false }] }); T.install.installUserGuard({ home }); await T.item.createItem(home, 'r', { title: 'R', repos: ['api'] }); writeSpec(w, 'r'); await approveSpec(w, 'r');
    const { api } = { api: path.join(w.root, 'api') }; const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: api, encoding: 'utf8' }).stdout.trim(); T.item.logAction(home, 'r', { action: 'merge', repo: 'api', sha: head, merged: head });
    for (let i = 0; i < 5; i++) await T.tick.tick(home, quiet);
    const said = T.news.allNews(home).filter((n) => ['trouble', 'cleared'].includes(n.kind)).map((n) => n.text); assert.equal(said.length, 1, said.join('\n')); assert.match(said[0], /exited 3/); assert.match(readFileSync(path.join(home, 'swarm.html'), 'utf8'), /Failing now/);
  } finally { w.done(); }
});

test('a silent machine: the primary says early what waits for it, and so does the command', async () => {
  const w = await world();
  try {
    const { T, home } = w; const { home2, heard, share } = twoMachines(w); const it = await T.item.createItem(home, 'x', { title: 'X', repos: ['api'], machine: 'lap' }); T.machines.assign(home, it);
    const yes = () => JSON.parse(run(w, 'gates.mjs', 'owner-ok', 'x', 'ship', '--subject', 'api@1', '--words', 'yes', '--home', home).stdout); const silent = () => T.news.allNews(home).filter((n) => n.kind === 'silent' || n.kind === 'cleared');
    heard(0); assert.match(yes().note, /lap acts on its next round/); heard(10); await T.tick.tick(home, quiet); heard(-1); await T.tick.tick(home, quiet); const before = silent().length;
    heard(12); const r = yes(); assert.equal(r.mailed, 'lap'); assert.match(r.note, /waiting: lap was last heard from 12 minutes ago/); assert.match((await T.remote.steer(home, { do: 'wake', item: 'x', name: 'x-coord' })).note, /waiting: lap/);
    await T.tick.tick(home, quiet); await T.tick.tick(home, quiet); const n = silent().slice(before); assert.equal(n.length, 1); assert.ok(n[0].needs_you); assert.match(n[0].text, /silent for 12 minutes.*Waiting for it: .*your yes \(ship\) for x.*wake x-coord/);
    heard(-1); await T.tick.tick(home, quiet); await T.tick.tick(home, quiet); assert.match(silent().at(-1).text, /lap is heard from again/); assert.equal(silent().length, before + 2);
    // Its own side: with the shared folder gone it notes the trouble, and says so once it is back.
    renameSync(share, `${share}.off`); const log = await T.tick.tick(home2, quiet); await T.tick.tick(home2, quiet); assert.match(log.join('\n'), /heartbeat FAILED: SHARE_GONE/); assert.equal(T.news.allNews(home2).length, 0);
    renameSync(`${share}.off`, share); for (let i = 0; i < 4; i++) await T.tick.tick(home2, quiet); await T.tick.tick(home, quiet);
    assert.equal(T.news.allNews(home).filter((x) => x.machine === 'lap' && /heartbeat is working again/.test(x.text)).length, 1);
  } finally { w.done(); }
});

test('a wait needs its question, except where plain code already reports it', async () => {
  const w = await world();
  try {
    const { T, home } = w; twoRepos(w); await T.item.createItem(home, 'q', { title: 'Q', repos: ['api'], kind: 'bug' }); const dir = T.item.itemDir(home, 'q'); const d = path.join(dir, 'status');
    const st = (name, ...a) => run(w, 'status.mjs', ...a, '--name', name, '--dir', d); const good = (r) => assert.equal(r.status, 0, r.stderr); const init = (name, role) => good(st(name, 'init', '--role', role, '--parent', 'p', '--effort', 'q', '--authority', 'f', '--categories', 'C'));
    const no = (r, kind) => { assert.equal(r.status, 1); assert.match(r.stderr, new RegExp(`NO_QUESTION[\\s\\S]*status\\.mjs" need ${kind} --name .*--question`)); };
    init('q-coord', 'coordinator'); init('q-api', 'worker');
    no(st('q-coord', 'update', '--state', 'waiting_decision', '--next', 'Read my last message'), 'decision'); no(st('q-coord', 'update', '--state', 'held_for_owner'), 'owner_gate'); no(st('q-coord', 'update', '--patch', '{"state":"waiting_decision"}'), 'decision'); no(st('q-new', 'init', '--role', 'helper', '--effort', 'q', '--authority', 'f', '--state', 'waiting_decision'), 'decision');
    assert.equal(json(path.join(d, 'q-coord.json')).state, 'launching', 'a refusal writes nothing');
    good(st('q-coord', 'need', 'decision', '--id', 'n1', '--state', 'waiting_decision', '--question', 'A or B? I pick A.')); assert.equal(json(path.join(d, 'q-coord.json')).state, 'waiting_decision'); good(st('q-coord', 'update', '--state', 'waiting_decision'));
    good(st('q-coord', 'answer', 'q-coord', 'n1', '--answer', 'A', '--by', 'p')); good(st('q-coord', 'update', '--last', 'read it')); good(st('q-coord', 'update', '--state', 'building'));
    // The worker that asked for the plan gate, until it is decided.
    no(st('q-api', 'update', '--state', 'waiting_decision'), 'decision'); put(dir, 'plan.md', 'cause'); await T.gates.request(home, 'q', 'plan', { by: 'q-api' }); good(st('q-api', 'update', '--state', 'waiting_decision'));
    await T.gates.review(home, 'q', 'plan', { by: 'r', verdict: 'fail', findings: 'x' }); await T.gates.decide(home, 'q', 'plan', { by: 'g', verdict: 'fail' }); no(st('q-api', 'update', '--state', 'waiting_decision'), 'decision');
    // The coordinator, while the owner has a spec to approve.
    writeSpec(w, 'q'); no(st('q-coord', 'update', '--state', 'held_for_owner'), 'owner_gate'); await T.gates.review(home, 'q', 'spec', { by: 'r1', verdict: 'pass', findings: 'x' }); good(st('q-coord', 'update', '--state', 'held_for_owner')); no(st('q-api', 'update', '--state', 'held_for_owner'), 'owner_gate');
    await T.gates.ownerOk(home, 'q', 'spec', { expect: T.gates.subject(home, 'q', 'spec'), words: 'yes' }); no(st('q-coord', 'update', '--state', 'held_for_owner'), 'owner_gate');
  } finally { w.done(); }
});

test('cleanup: a finished session never blocks it, a busy one only for now, and unsaved work always', async () => {
  const w = await world();
  try {
    const { T, home } = w; twoRepos(w); T.install.installUserGuard({ home }); const news = (id) => T.news.allNews(home).filter((n) => n.kind === 'cleanup' && n.item === id).map((n) => n.text); const acts = (id) => T.item.actionsOf(home, id).filter((a) => a.action === 'cleanup');
    const go = () => T.tick.tick(home, quiet); const later = (id) => { const f = path.join(T.item.itemDir(home, id), 'cleanup.json'); writeFileSync(f, JSON.stringify({ ...json(f), at: ago(20) })); };
    const be = (name, p) => w.setAgents((a) => { const x = a.find((y) => y.name === name); delete x.status; delete x.state; delete x.pid; Object.assign(x, p); }); const stops = () => w.fake().calls.filter((c) => c[0] === 'stop').length;
    const ship = async (id) => { await T.item.createItem(home, id, { title: id, repos: ['api'] }); writeSpec(w, id); await approveSpec(w, id); const s = await buildIn(w, id, 'api', { [`${id}.txt`]: id }); await T.item.setState(home, id, 'shipped'); return s.trees.api; };
    // Ended its turn with a question: listed as blocked, with no process.
    const a = await ship('a'); be('a-api', { state: 'blocked' }); await go(); assert.ok(!existsSync(a)); assert.deepEqual(news('a'), []); assert.equal(stops(), 0); assert.equal(T.cleanup.cleanupState(home, 'a').done, true);
    // Busy: kept, with the real reason, said once, and never stopped. Then it ends.
    const b = await ship('b'); be('b-api', { status: 'busy' }); await go(); await go(); later('b'); await go(); assert.ok(existsSync(b)); assert.equal(stops(), 0); assert.equal(news('b').length, 1); assert.match(news('b')[0], /b-api is working in it/); assert.doesNotMatch(news('b')[0], /only here/); assert.equal(acts('b').length, 1, 'logged once');
    be('b-api', { status: 'idle' }); await go(); assert.ok(existsSync(b), 'not every minute'); later('b'); await go(); assert.ok(!existsSync(b)); assert.equal(stops(), 1, 'an idle one is stopped first'); assert.equal(acts('b').length, 2);
    // Work that exists only here stays, however often it looks, and in the end a person is asked.
    const c = await ship('c'); be('c-api', { state: 'blocked' }); put(c, 'draft.txt', 'x'); await go(); later('c'); await go(); assert.ok(existsSync(path.join(c, 'draft.txt'))); assert.equal(news('c').length, 1); assert.match(news('c')[0], /uncommitted: draft\.txt/);
    const f = path.join(T.item.itemDir(home, 'c'), 'cleanup.json'); writeFileSync(f, JSON.stringify({ ...json(f), tries: T.cleanup.MAX_TRIES - 1, at: ago(20) })); await go(); later('c'); await go(); assert.equal(news('c').length, 2); assert.match(news('c')[1], /stopped trying/); assert.ok(existsSync(c));
    // A live process counts whatever the listing calls it, and an item cleaned half-way by an older version is picked up.
    be('c-api', { state: 'blocked', pid: process.pid }); assert.match(T.cleanup.cleanup(home, 'c').kept[0].why, /working in it/);
    const { rmSync } = await import('node:fs'); rmSync(f); assert.equal(T.cleanup.cleanupState(home, 'c').due, true);
  } finally { w.done(); }
});

test('an item on another machine: the primary shows the same subject and answer, and an old subject is still refused', async () => {
  const w = await world();
  try {
    const { T, home } = w; const { home2, share } = twoMachines(w, { mode: 'owner' }); const w2 = { ...w, home: home2 }; const it = await T.item.createItem(home, 'm', { title: 'M', repos: ['api'], machine: 'lap' }); T.machines.assign(home, it);
    const show = (tool, ...a) => { const r = run(w, tool, ...a, '--home', home); assert.equal(r.status, 0, r.stderr); return r.stdout; }; const status = () => JSON.parse(show('gates.mjs', 'status', 'm')); const ship = () => JSON.parse(show('ship.mjs', 'm')); const sync = () => T.tick.tick(home2, quiet);
    assert.match(status().mirror.note, /lap hasn't written/); await sync(); writeSpec(w2, 'm'); await T.gates.review(home2, 'm', 'spec', { by: 'r', verdict: 'pass', findings: 'x' }); await sync();
    let s = status(); assert.equal(s.spec.subject, T.gates.subject(home2, 'm', 'spec')); assert.equal(s.spec.passed, true); assert.match(readFileSync(s.mirror.spec, 'utf8'), /^# Spec/); assert.equal(s.mirror.machine, 'lap'); assert.equal(s.mirror.stale, false); assert.equal(s.mirror.note, undefined);
    // Changed after the owner saw it: the yes is refused where the item is.
    const f = path.join(home2, 'items/m/spec.md'); const text = readFileSync(f, 'utf8'); writeFileSync(f, `${text}\nmore\n`); await T.gates.ownerOk(home, 'm', 'spec', { expect: s.spec.subject, words: 'yes' }); await sync(); assert.equal(T.gates.specApproved(home2, 'm').ok, false); await T.tick.tick(home, quiet); assert.ok(T.news.allNews(home).some((n) => n.kind === 'changed' && /look again/.test(n.text)));
    writeFileSync(f, text); await T.gates.ownerOk(home, 'm', 'spec', { expect: status().spec.subject, words: 'yes' }); await sync(); assert.equal(T.gates.specApproved(home2, 'm').ok, true);
    await buildIn(w2, 'm', 'api', GOOD.api); await passCommit(w2, 'm'); await sync(); s = status(); const own = T.ship.decide(home2, 'm'); assert.equal(own.action, 'owner');
    assert.equal(T.ship.ownerWait(home2, 'm'), 'ship'); for (const [g, v] of Object.entries(T.gates.overview(home2, 'm'))) assert.deepEqual(s[g], v); const { mirror, ...far } = ship(); assert.deepEqual(far, own); assert.deepEqual(s.ship, own); assert.equal(mirror.state, 'building');
    assert.match(show('item.mjs', 'list'), /^m {2}building .* on lap/m); assert.equal(T.item.loadItem(home, 'm').state, 'spec', 'its own copy is old');
    const v = path.join(share, 'items/m/lap.e1/view.json'); writeFileSync(v, JSON.stringify({ ...json(v), at: ago(50) })); s = status(); assert.equal(s.mirror.stale, true); assert.match(s.mirror.note, /STALE: lap last wrote this 50 minutes ago/); assert.equal(ship().mirror.stale, true);
  } finally { w.done(); }
});

test('a shipped item says so, with the commits its gates passed, also once its branches are gone and from another machine', async () => {
  const w = await world();
  try {
    const { T, home } = w; const { home2, share } = twoMachines(w); const w2 = { ...w, home: home2 }; const it = await T.item.createItem(home, 'd', { title: 'D', repos: ['api'], machine: 'lap' }); T.machines.assign(home, it); const sync = () => T.tick.tick(home2, quiet);
    await sync(); writeSpec(w2, 'd'); await approveSpec(w2, 'd'); await buildIn(w2, 'd', 'api', GOOD.api); await passCommit(w2, 'd'); const sub = T.gates.subject(home2, 'd', 'commit'); w.setAgents((a) => a.forEach((x) => { x.status = 'stopped'; })); await sync();
    assert.equal(T.item.loadItem(home2, 'd').state, 'shipped'); assert.equal(T.item.heads(T.item.loadItem(home2, 'd')).api, null, 'cleanup took the branch');
    const show = (h, tool, ...a) => { const r = run(w, tool, ...a, '--home', h); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
    for (const h of [home2, home]) {
      const g = show(h, 'gates.mjs', 'status', 'd'); for (const k of ['spec', 'commit', 'proof']) assert.equal(g[k].passed, true, `${k}: ${g[k].why}`); assert.equal(g.commit.subject, sub);
      const s = show(h, 'ship.mjs', 'd'); assert.equal(s.action, 'shipped'); assert.equal(s.subject, sub); assert.match(s.reasons[0], /^api merged into main as [0-9a-f]{12}$/);
    }
    // For showing only: what acts on the item still sees no proven work.
    assert.equal(T.ship.decide(home2, 'd').action, 'worker');
    // A finished item's view from an older version is written again.
    const v = path.join(share, 'items/d/lap.e1/view.json'); const old = json(v); writeFileSync(v, JSON.stringify({ ...old, basis: old.basis.slice(2), ship: { action: 'worker' } })); await sync(); assert.equal(json(v).ship.action, 'shipped');
    await T.item.createItem(home, 'e', { title: 'E', repos: ['api'] }); await T.item.setState(home, 'e', 'closed'); const e = show(home, 'ship.mjs', 'e'); assert.equal(e.action, 'closed'); assert.match(e.reasons[0], /nothing was merged/);
  } finally { w.done(); }
});
