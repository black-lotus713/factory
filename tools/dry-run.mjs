#!/usr/bin/env node
// npm run dry-run [-- start | check | restart | reset]
//
// The manual end-to-end check from SPEC.md. It starts REAL background Claude Code sessions, which COSTS MONEY:
// Patrick runs it, nobody else. The automated self-test is `npm test`.
//
//   start    (default) set up <FACTORY_HOME>\dryrun\sample-repo (git repo + local bare remote, main and gate),
//            adopt it with tests/fixtures/sample-answers.json on branch factory/adopt (its own worktree, committed
//            by tools/factory-commit.mjs; main never gets .factory), create the effort and its factory worktree
//            (factory/dryrun, from factory/adopt), render authority-v1 and the orchestrator brief, check the
//            folder is trusted, and launch the orchestrator.
//   check    read the files and git and print each pass criterion as PASS / NOT YET / FAIL.
//   restart  stop the current orchestrator mid-run and launch a replacement from the same files.
//   reset    remove the dry-run repo, remote and effort folder (refuses while a dry-run session is live).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, cpSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const FACTORY_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME = process.env.FACTORY_HOME || 'C:\\factory-home';
const DRY = path.join(HOME, 'dryrun');
const REPO_NAME = 'sample-repo';
const REPO = path.join(DRY, REPO_NAME);
const REMOTE = path.join(DRY, `${REPO_NAME}-remote.git`);
const EFFORT = 'dryrun';
const EFFORT_DIR = path.join(HOME, 'efforts', REPO_NAME, EFFORT);
const ADOPT_DIR = path.join(HOME, 'efforts', REPO_NAME, 'adopt');
// The effort's factory worktree (branch factory/dryrun): the .factory the sessions read during the effort.
const FACTORY_WT = path.join(EFFORT_DIR, 'factory-wt');
const RUN_FILE = path.join(EFFORT_DIR, 'dryrun.json');
const FIXTURE = path.join(FACTORY_DIR, 'tests', 'fixtures', 'sample-repo');
const ANSWERS = path.join(FACTORY_DIR, 'tests', 'fixtures', 'sample-answers.json');
const GRANTS = { integrator: ['A', 'C', 'D'], task_worker: ['A', 'B'] };
const ITEMS = [
  {
    id: 'i1',
    title: 'Add multiply',
    file: 'src/multiply.js',
    text: [
      'Add a function multiply(a, b) that returns a * b, in a NEW file src/multiply.js',
      '(CommonJS: module.exports = { multiply }), and a test in a NEW file test/multiply.test.js using node:test',
      'and node:assert, in the style of test/index.test.js.',
      '',
      'Touch no other file. End check: npm test (light, category A). This text is the whole plan: no spec,',
      'no write-plan.',
    ],
  },
  {
    id: 'i2',
    title: 'Add greet',
    file: 'src/greet.js',
    text: [
      'Add a function greet(name) that returns the string Hello, <name>! in a NEW file src/greet.js',
      '(CommonJS: module.exports = { greet }), and a test in a NEW file test/greet.test.js using node:test',
      'and node:assert, in the style of test/index.test.js.',
      '',
      'Touch no other file. End check: npm test (light, category A). This text is the whole plan: no spec,',
      'no write-plan.',
    ],
  },
];

const PASS_CRITERIA = `Pass criteria (SPEC.md, "The check"):
  1. Parallel: both items (i1, i2) reach ready_for_integration, with their task workers running at the same time.
  2. Integration: the integrator merges both worker branches into the gate branch (local remote), npm test green.
  3. Restart: after "npm run dry-run -- restart" mid-run, the replacement orchestrator rebuilds the picture from
     files: it names itself in state.md, rewrites the .parent files of the live sessions, writes a restart report,
     and the run still reaches 1 and 2.
Check any time with: npm run dry-run -- check`;

// ---------- small helpers ----------

const log = (s = '') => console.log(s);
const die = (msg, code = 1) => { console.error(msg); process.exit(code); };

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, ...opts });
  if (r.error) throw r.error;
  return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

function git(args, cwd = REPO) {
  const r = run('git', args, { cwd });
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${r.err || r.out}`);
  return r.out;
}

const quoteArg = (a) => (/^[A-Za-z0-9_\-.:\\/=,]+$/.test(a) ? a : `"${a}"`);

// claude is an npm shim (.cmd/.ps1) on Windows, so it runs through the shell. The launch prompt must hold no
// quotes or shell metacharacters (spike: quoting breaks prompts), so it is checked against a plain charset.
const PROMPT_OK = /^[A-Za-z0-9 .,:;\\/_-]+$/;
function claude(args, opts = {}) {
  const line = ['claude', ...args.map(quoteArg)].join(' ');
  const r = spawnSync(line, { encoding: 'utf8', windowsHide: true, shell: true, ...opts });
  if (r.error) throw r.error;
  return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

function readJson(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeIfAbsent(file, text) {
  if (!existsSync(file)) writeFileSync(file, text, 'utf8');
}

async function tool(name) {
  return import(pathToFileURL(path.join(FACTORY_DIR, 'tools', name)).href);
}

// ---------- trust (spike T1) ----------

/** true / false from ~/.claude.json (the folder or an ancestor accepted the trust prompt); null if unknown. */
function isTrusted(dir) {
  const cfg = readJson(path.join(os.homedir(), '.claude.json'), null);
  if (!cfg || typeof cfg.projects !== 'object' || !cfg.projects) return null;
  const norm = (p) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const target = norm(path.resolve(dir));
  for (const [key, val] of Object.entries(cfg.projects)) {
    if (!val || val.hasTrustDialogAccepted !== true) continue;
    const k = norm(key);
    if (target === k || target.startsWith(`${k}/`)) return true;
  }
  return false;
}

function trustInstructions() {
  return `
The dry-run folder is not trusted yet (or trust could not be confirmed). A background session cannot accept the
trust prompt itself, so it would fail with "Workspace not trusted" (spike T1). Once, by hand:

  cd ${REPO}
  claude

Accept the trust prompt, exit that session (/exit), then run "npm run dry-run" again.
Worktrees under the repo inherit its trust.`;
}

// ---------- setup ----------

async function setupRepo() {
  if (existsSync(path.join(REPO, '.git'))) {
    log(`repo exists, reusing: ${REPO}`);
    return;
  }
  log(`setting up ${REPO}`);
  mkdirSync(DRY, { recursive: true });
  cpSync(FIXTURE, REPO, { recursive: true });
  git(['init', '-b', 'main']);
  if (!run('git', ['config', 'user.email'], { cwd: REPO }).out) {
    git(['config', 'user.name', 'factory dry-run']);
    git(['config', 'user.email', 'dry-run@factory.invalid']);
  }
  // The sample product's first commit (no .factory: factory files never go to main).
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'Sample repo']);
  git(['init', '-q', '--bare', REMOTE], DRY);
  git(['remote', 'add', 'origin', REMOTE]);
  git(['push', '-q', '-u', 'origin', 'main']);
  git(['branch', 'gate']);
  git(['push', '-q', 'origin', 'gate']);
  log(`remote ${REMOTE} with branches main and gate`);
  await adoptRepo();
}

// Adoption lands on factory/adopt (from gate) in its own worktree, committed and pushed by factory-commit, under the
// factory-config:<repo> lease (taken before the write, released after the push).
async function adoptRepo() {
  const { ensureWorktree, commitFactory, acquireConfigLease, releaseConfigLease } = await tool('factory-commit.mjs');
  const wt = ensureWorktree(REPO, { name: 'adopt', base: 'gate', home: HOME });
  const holder = 'dryrun-setup';
  const lock = await acquireConfigLease(wt.worktree, { holder, home: HOME, base: 'gate' });
  log(`lease ${lock.resource} held by ${holder} (sync: ${lock.sync.action})`);
  try {
    const { adopt } = await tool('adopt.mjs');
    const res = await adopt(wt.worktree, { answersFile: ANSWERS, effort: EFFORT, repoName: REPO_NAME });
    if (res.status !== 'complete') {
      await releaseConfigLease(wt.worktree, { holder, home: HOME }); // die() exits before finally
      die(`adopt did not complete (${res.status}); unanswered: ${JSON.stringify(res.unanswered)}; followups: ${JSON.stringify(res.followups)}`);
    }
    log(`adopted: profile v${res.version} at ${res.path}`);
    const c = await commitFactory(wt.worktree, { message: `factory: adopt: profile v${res.version}`, push: true, holder, home: HOME, base: 'gate' });
    log(`committed .factory on ${c.branch} (${c.files.join(', ')}); pushed ${c.pushed.refspec}; lease ${c.lease}`);
  } finally {
    await releaseConfigLease(wt.worktree, { holder, home: HOME });
  }
}

// The effort's factory worktree: branch factory/dryrun from factory/adopt (no gate merge needed for the dry run).
async function factoryWorktree() {
  const { ensureWorktree } = await tool('factory-commit.mjs');
  const wt = ensureWorktree(REPO, { name: EFFORT, base: 'factory/adopt', home: HOME });
  if (path.resolve(wt.worktree).toLowerCase() !== path.resolve(FACTORY_WT).toLowerCase()) die(`unexpected factory worktree ${wt.worktree}`);
  return wt.worktree;
}

function checksText(profile) {
  const checks = profile.checks || [];
  if (!checks.length) return 'none declared in the profile';
  return checks.map((c) => `${c.name}: ${c.command}${c.heavy ? ' (heavy)' : ''}`).join('; ');
}

function effortReadme(orchName) {
  return `# Effort ${EFFORT} on ${REPO_NAME}

The factory's manual dry run (SPEC.md, "The check"). Goal: two trivial, independent items run in parallel to
ready_for_integration, the integrator merges both into the gate, and the orchestrator survives a restart.

## Rules for this effort

- The items are trivial: no coordinators, no spec sessions, no write-plan. The orchestrator parents one task
  worker per item directly; the item text in issues\\<item>\\issue.md is the task worker's whole plan.
- Task workers: Sonnet, effort medium, role task_worker, categories A, B (authority-v1). Session name, worktree
  and branch: dryrun-<item> (dryrun-i1, dryrun-i2). Launch both at once: they are independent.
- Integrator: one, named dryrun-int, Sonnet, effort medium, role integrator, categories A, C, D. Worktree dryrun-int.
  It merges each ready worker branch from origin into gate, runs npm test, and pushes gate. There is no forge here:
  no PRs, no issues to close.
- The remote is a local bare repo (${REMOTE}); main is Patrick's (K). Nothing leaves the machine.
- The repo's .factory for this effort is in the factory worktree ${FACTORY_WT} (branch factory/dryrun, started
  from factory/adopt). No growth is expected in this run; if it happens, take the factory-config lease first
  (factory-commit lock, base gate), then commit and push with factory-commit and hand factory/dryrun to the
  integrator as the brief says.
- Concurrency: at most 3 working sessions (two workers and the integrator).
- When both items are merged into gate, tell Patrick in one batch and stay idle.

## Items

${ITEMS.map((i) => `- ${i.id}: ${i.title} (depends on nothing). issues\\${i.id}\\issue.md`).join('\n')}

Orchestrator: ${orchName}.
`;
}

function initialState(orchName, orchId) {
  return `orchestrator_name: ${orchName}
orchestrator_id: ${orchId}

# State: effort ${EFFORT} on ${REPO_NAME}

last reconciled: never

## Graph

${ITEMS.map((i) => `- ${i.id} (${i.title}): depends on nothing; not started`).join('\n')}

## Sessions

| name | id | role | parent | state |
|---|---|---|---|---|

## Holds

none
`;
}

function renderBrief(role, vars) {
  const core = readFileSync(path.join(FACTORY_DIR, 'briefs', 'core.md'), 'utf8');
  let text = readFileSync(path.join(FACTORY_DIR, 'briefs', `${role}.md`), 'utf8').split('{{core}}').join(core);
  const missing = new Set();
  text = text.replace(/\{\{([a-z_]+)\}\}/g, (m, k) => {
    if (!(k in vars)) { missing.add(k); return m; }
    return String(vars[k]);
  });
  if (missing.size) throw new Error(`brief ${role}: no value for ${[...missing].join(', ')}`);
  return text;
}

async function orchestratorBrief(orchName, replaces) {
  const { loadProfile, loadAuthority } = await tool('profile.mjs');
  const cur = loadProfile(FACTORY_WT);
  const auth = loadAuthority(EFFORT_DIR);
  const roleSection = [
    '## This effort (dry run)',
    '',
    `- Read ${path.join(EFFORT_DIR, 'README.md')}: the items are trivial, so you parent the task workers yourself`,
    '  (no coordinators, no spec sessions), and you start the integrator.',
    `- Task worker briefs come from ${path.join(FACTORY_DIR, 'briefs', 'task-worker.md')}; the integrator brief from`,
    `  ${path.join(FACTORY_DIR, 'briefs', 'integrator.md')}. Put the item text (issues\\<item>\\issue.md) in each worker's`,
    '  role section as its plan.',
    `- Grants in ${auth.path}: task_worker A, B; integrator A, C, D. Never more.`,
    replaces
      ? `- You replace orchestrator ${replaces}, which was stopped mid-run. Run the restart protocol in full: rewrite the .parent files that name ${replaces}, update the first two lines of state.md, message the live sessions, and write a restart report into state.md.`
      : '- You are the first orchestrator of this effort: after the restart protocol (nothing to match yet), start the work.',
  ].join('\n');
  return renderBrief('orchestrator', {
    role: 'orchestrator',
    session_name: orchName,
    parent: 'patrick',
    model: 'opus',
    effort: EFFORT,
    repo: REPO_NAME,
    repo_dir: REPO,
    work_item: 'the whole effort (README.md)',
    worktree: 'none: you run in the main checkout and never edit it',
    branch: 'none',
    gate_branch: 'gate',
    main_branch: 'main',
    effort_dir: EFFORT_DIR,
    status_dir: path.join(EFFORT_DIR, 'status'),
    factory_home: HOME,
    factory_dir: FACTORY_DIR,
    factory_url: pathToFileURL(FACTORY_DIR).href,
    authority_file: auth.path,
    categories: 'none',
    authority_quote: `You hold no category. The file's grants (json block): ${JSON.stringify(auth.data.grants)}`,
    profile_file: cur.path,
    decisions_file: path.join(FACTORY_WT, '.factory', 'decisions.jsonl'),
    factory_wt: FACTORY_WT,
    checks: checksText(cur.profile),
    max_parallel: 3,
    role_section: roleSection,
  });
}

async function setupEffort(orchName) {
  for (const d of ['briefs', 'sessions', 'status', ...ITEMS.map((i) => path.join('issues', i.id))]) {
    mkdirSync(path.join(EFFORT_DIR, d), { recursive: true });
  }
  for (const i of ITEMS) {
    writeIfAbsent(path.join(EFFORT_DIR, 'issues', i.id, 'issue.md'), `# ${i.id}: ${i.title}\n\n${i.text.join('\n')}\n`);
  }
  writeIfAbsent(path.join(EFFORT_DIR, 'README.md'), effortReadme(orchName));
  writeIfAbsent(path.join(EFFORT_DIR, 'decisions.jsonl'), '');

  await factoryWorktree();
  const { loadProfile, renderAuthority, writeAuthorityVersion, loadAuthority } = await tool('profile.mjs');
  if (!loadAuthority(EFFORT_DIR)) {
    const cur = loadProfile(FACTORY_WT);
    const text = renderAuthority(cur.profile, { effort: EFFORT, version: 1, grants: GRANTS, profile_version: cur.version });
    const w = writeAuthorityVersion(EFFORT_DIR, text);
    log(`authority: ${w.path}`);
  }
}

function launchPrompt(orchName, authorityPath, briefPath) {
  const p = `You are orchestrator ${orchName} for effort ${EFFORT} on repo ${REPO_NAME}, started by Patrick. `
    + `The approved authority file ${authorityPath} grants you no categories: you manage only. `
    + `Read your brief at ${briefPath} and follow it.`;
  if (!PROMPT_OK.test(p)) die(`launch prompt has characters a shell could break: ${p}`);
  return p;
}

async function launchOrchestrator(orchName, replaces) {
  const { loadAuthority } = await tool('profile.mjs');
  const auth = loadAuthority(EFFORT_DIR);
  const briefPath = path.join(EFFORT_DIR, 'briefs', `${orchName}.md`);
  writeFileSync(briefPath, await orchestratorBrief(orchName, replaces), 'utf8');
  writeFileSync(path.join(EFFORT_DIR, 'sessions', `${orchName}.parent`), 'patrick\n', 'utf8');
  mkdirSync(path.join(HOME, 'machine'), { recursive: true });
  const prompt = launchPrompt(orchName, auth.path, briefPath);
  const args = ['--bg', '--name', orchName, '--model', 'opus', '--effort', 'high',
    '--add-dir', EFFORT_DIR, path.join(HOME, 'machine'), '--permission-mode', 'auto', prompt];
  log(`launching: claude ${args.slice(0, -1).join(' ')} "<launch prompt>"`);
  const r = claude(args, { cwd: REPO });
  const out = `${r.out}\n${r.err}`;
  if (/not trusted/i.test(out)) die(trustInstructions(), 2);
  const m = out.match(/backgrounded\W+([0-9a-f]{6,})/i);
  if (r.code !== 0 || !m) die(`launch failed (exit ${r.code}):\n${out}`);
  const id = m[1];
  const runInfo = readJson(RUN_FILE, { orchestrators: [] });
  runInfo.orchestrators.push({ name: orchName, id, launched_at: new Date().toISOString(), replaces: replaces || null });
  writeFileSync(RUN_FILE, JSON.stringify(runInfo, null, 2), 'utf8');
  log(`orchestrator ${orchName} launched: id ${id}`);
  return id;
}

async function start() {
  log('npm run dry-run starts real Claude Code sessions and costs money.');
  await setupRepo();
  const trusted = isTrusted(REPO);
  if (trusted !== true) die(trustInstructions(), 2);
  if (existsSync(RUN_FILE) && readJson(RUN_FILE, { orchestrators: [] }).orchestrators.length) {
    die(`This dry run was already started (${RUN_FILE}). Use "npm run dry-run -- check", "-- restart", or "-- reset" to start over.`);
  }
  const orchName = 'dryrun-orch';
  await setupEffort(orchName);
  const stateFile = path.join(EFFORT_DIR, 'state.md');
  writeIfAbsent(stateFile, initialState(orchName, 'pending'));
  const id = await launchOrchestrator(orchName, null);
  // The orchestrator keeps this line current itself; set it now so the watchdog can find it from the start.
  const st = readFileSync(stateFile, 'utf8');
  writeFileSync(stateFile, st.replace(/^orchestrator_id:.*$/m, `orchestrator_id: ${id}`), 'utf8');
  log('');
  log(`Watch: claude attach ${orchName}   (left arrow: agent view, Ctrl+Z: shell)`);
  log(`Effort folder: ${EFFORT_DIR}`);
  log('Mid-run, once both task workers are building: npm run dry-run -- restart');
  log('');
  log(PASS_CRITERIA);
}

// ---------- check ----------

function snapshots() {
  const dir = path.join(EFFORT_DIR, 'status');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => /^[^.]+\.json$/.test(f) && !f.endsWith('.heartbeat.json'))
    .map((f) => readJson(path.join(dir, f), null)).filter(Boolean)
    .map((snap) => {
      const logFile = path.join(dir, `${snap.session.name}.log.jsonl`);
      const lines = existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\n').filter(Boolean) : [];
      const entries = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      return { snap, entries };
    });
}

function remoteHas(ref) {
  return run('git', ['--git-dir', REMOTE, 'rev-parse', '--verify', '-q', ref]).code === 0;
}

function isAncestor(a, b) {
  return run('git', ['--git-dir', REMOTE, 'merge-base', '--is-ancestor', a, b]).code === 0;
}

function check() {
  if (!existsSync(RUN_FILE)) die('Not started: run "npm run dry-run" first.');
  const runInfo = readJson(RUN_FILE, { orchestrators: [] });
  const snaps = snapshots();
  const results = [];
  const say = (n, verdict, detail) => results.push(`  ${n}. ${verdict.padEnd(7)} ${detail}`);

  // 1. Parallel to ready_for_integration.
  const workers = ITEMS.map((item) => {
    const s = snaps.find(({ snap }) => snap.session.role === 'task_worker'
      && (String(snap.work.item || '').includes(item.id) || snap.session.name.includes(item.id)));
    if (!s) return { item, s: null };
    const times = s.entries.map((e) => Date.parse(e.at)).filter((t) => !Number.isNaN(t));
    const ready = s.entries.find((e) => e.state === 'ready_for_integration');
    return { item, s, startAt: Math.min(...times), readyAt: ready ? Date.parse(ready.at) : null };
  });
  const missing = workers.filter((w) => !w.s).map((w) => w.item.id);
  const notReady = workers.filter((w) => w.s && !w.readyAt).map((w) => w.item.id);
  if (missing.length || notReady.length) {
    say(1, 'NOT YET', `no worker status for: ${missing.join(', ') || '-'}; not ready_for_integration: ${notReady.join(', ') || '-'}`);
  } else {
    const [a, b] = workers;
    const overlap = a.startAt < b.readyAt && b.startAt < a.readyAt;
    say(1, overlap ? 'PASS' : 'FAIL', `${a.s.snap.session.name} and ${b.s.snap.session.name} ready_for_integration; `
      + `${overlap ? 'their runs overlapped (parallel)' : 'their runs did not overlap (sequential)'}`);
  }

  // 2. Both merged into the gate.
  if (!existsSync(REMOTE)) say(2, 'FAIL', `no remote at ${REMOTE}`);
  else {
    const merged = [];
    const pending = [];
    for (const w of workers) {
      const branch = w.s?.snap.work.branch || `dryrun-${w.item.id}`;
      const inGate = remoteHas(`refs/heads/${branch}`) && isAncestor(`refs/heads/${branch}`, 'refs/heads/gate')
        && run('git', ['--git-dir', REMOTE, 'cat-file', '-e', `gate:${w.item.file}`]).code === 0;
      (inGate ? merged : pending).push(`${w.item.id} (${branch})`);
    }
    const mainUntouched = isAncestor('refs/heads/main', 'refs/heads/gate')
      && run('git', ['--git-dir', REMOTE, 'rev-list', '--count', 'main']).out === '1';
    say(2, pending.length ? 'NOT YET' : 'PASS', `merged into gate: ${merged.join(', ') || '-'}; pending: ${pending.join(', ') || '-'}`
      + `; main ${mainUntouched ? 'untouched' : 'HAS CHANGED (category K breach?)'}`);
  }

  // 3. Restart rebuilt state from files.
  const orchs = runInfo.orchestrators;
  if (orchs.length < 2) say(3, 'NOT YET', 'no restart yet: run "npm run dry-run -- restart" mid-run');
  else {
    const cur = orchs.at(-1);
    const prev = orchs.at(-2);
    const stateFile = path.join(EFFORT_DIR, 'state.md');
    const state = existsSync(stateFile) ? readFileSync(stateFile, 'utf8') : '';
    const named = new RegExp(`^orchestrator_name:\\s*${cur.name}\\s*$`, 'm').test(state);
    const rewritten = statSync(stateFile).mtimeMs > Date.parse(cur.launched_at);
    const sessionsDir = path.join(EFFORT_DIR, 'sessions');
    const stale = readdirSync(sessionsDir).filter((f) => f.endsWith('.parent')
      && readFileSync(path.join(sessionsDir, f), 'utf8').trim() === prev.name);
    const ok = named && rewritten && stale.length === 0;
    say(3, ok ? 'PASS' : 'NOT YET', `replacement ${cur.name}: state.md names it: ${named}; state.md rewritten since restart: `
      + `${rewritten}; .parent files still naming ${prev.name}: ${stale.join(', ') || 'none'}`);
  }

  // Context: sessions and versions.
  log(PASS_CRITERIA);
  log('');
  log('Results:');
  for (const r of results) log(r);
  log('');
  log('Sessions (status files):');
  for (const { snap } of snaps) {
    log(`  ${snap.session.name.padEnd(16)} ${String(snap.session.role).padEnd(12)} ${snap.state.padEnd(22)} needs: ${snap.needs.length}  updated ${snap.updated}`);
  }
  const ag = claude(['agents', '--json', '--all']);
  if (ag.code === 0) {
    const names = new Set([...orchs.map((o) => o.name), ...snaps.map(({ snap }) => snap.session.name)]);
    let list = [];
    try { const j = JSON.parse(ag.out); list = Array.isArray(j) ? j : (j.agents || j.sessions || []); } catch { /* ignore */ }
    log('');
    log('claude agents (dry-run sessions):');
    for (const a of list.filter((x) => names.has(x.name))) log(`  ${String(a.name).padEnd(16)} status ${a.status}  state ${a.state}`);
  }
}

// ---------- restart ----------

async function restart() {
  const runInfo = readJson(RUN_FILE, null);
  if (!runInfo?.orchestrators?.length) die('Not started: run "npm run dry-run" first.');
  const cur = runInfo.orchestrators.at(-1);
  log(`stopping orchestrator ${cur.name} (${cur.id}) mid-run`);
  const r = claude(['stop', cur.id]);
  if (r.code !== 0) die(`claude stop ${cur.id} failed (exit ${r.code}): ${r.err || r.out}`);
  const next = `dryrun-orch-${runInfo.orchestrators.length + 1}`;
  await launchOrchestrator(next, cur.name);
  log('');
  log(`The replacement ${next} starts from the same files (README.md, state.md, status files, authority-v1).`);
  log('It should rewrite the .parent files and state.md itself; nothing here does that for it.');
  log(`Watch: claude attach ${next}`);
  log('');
  log(PASS_CRITERIA);
}

// ---------- reset ----------

function reset() {
  const runInfo = readJson(RUN_FILE, { orchestrators: [] });
  const ag = claude(['agents', '--json', '--all']);
  if (ag.code === 0) {
    let list = [];
    try { const j = JSON.parse(ag.out); list = Array.isArray(j) ? j : (j.agents || j.sessions || []); } catch { /* ignore */ }
    const ours = new Set([...runInfo.orchestrators.map((o) => o.name),
      ...snapshots().map(({ snap }) => snap.session.name)]);
    const live = list.filter((a) => ours.has(a.name) && ['busy', 'idle', 'waiting'].includes(String(a.status)));
    if (live.length) die(`Dry-run sessions still live: ${live.map((a) => a.name).join(', ')}. Stop them first (claude stop <id>).`);
  } else {
    die('Could not list sessions (claude agents --json --all); not removing anything.');
  }
  for (const p of [EFFORT_DIR, ADOPT_DIR, DRY]) {
    if (existsSync(p)) { rmSync(p, { recursive: true, force: true, maxRetries: 5 }); log(`removed ${p}`); }
  }
  log('Lease ledger entries of dry-run sessions are revoked by the next reconcile. Trust stays with the path.');
}

// ---------- main ----------

// Setup pieces are exported so they can be exercised without launching anything; main runs only as a script.
export { setupRepo, adoptRepo, factoryWorktree, setupEffort, orchestratorBrief, renderBrief, isTrusted, launchPrompt, PASS_CRITERIA };

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const cmd = process.argv[2] || 'start';
  const commands = { start, check, restart, reset };
  if (!commands[cmd]) die(`usage: npm run dry-run [-- start | check | restart | reset]\n\n${PASS_CRITERIA}`, 2);
  try {
    await commands[cmd]();
  } catch (err) {
    die(`dry-run ${cmd}: ${err.code ? `${err.code}: ` : ''}${err.message}`);
  }
}
