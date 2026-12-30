// A small factory for the v2 tests: two repos with real git remotes, a fake `claude` on the PATH, one home.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { importTool, REPO_ROOT } from './helpers.mjs';

export const sh = (cwd, ...a) => { const r = spawnSync('git', a, { cwd, encoding: 'utf8' }); if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
export const put = (dir, f, text) => { const p = path.join(dir, f); mkdirSync(path.dirname(p), { recursive: true }); writeFileSync(p, text); };
export const commit = (dir, msg) => { sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '-m', msg); return sh(dir, 'rev-parse', 'HEAD'); };
export const code = (c) => (e) => { if (e.code !== c) throw new Error(`expected ${c}, got ${e.code}: ${e.message}`); return true; };

const FAKE = `
const fs = require('fs'); const f = process.env.FAKE_CLAUDE; const a = process.argv.slice(2);
const s = JSON.parse(fs.readFileSync(f, 'utf8')); const save = () => fs.writeFileSync(f, JSON.stringify(s));
const v = (k) => a[a.indexOf(k) + 1]; s.calls.push(a);
if (a[0] === 'agents') console.log(JSON.stringify(s.agents));
else if (a[0] === 'stop') { s.agents.find((x) => x.sessionId === a[1]).status = 'stopped'; }
else if (a.includes('--resume') && s.copy) { const c = s.copy; delete s.copy; const n = 'cc' + String(s.agents.length).padStart(6, '0'); s.agents.push({ sessionId: n + '-0000-4000-8000-000000000000', name: 'a-new-name', status: 'busy', cwd: process.cwd(), startedAt: Date.now() }); console.log(c === 'said' ? 'backgrounded · ' + n + ' · a-new-name' : 'backgrounded'); }
else if (a.includes('--resume')) { s.agents.find((x) => x.sessionId === v('--resume')).status = 'busy'; console.log('backgrounded'); }
else { const n = String(s.agents.length + 1).padStart(8, 'a'); const id = n + '-0000-4000-8000-000000000000'; s.agents.push({ sessionId: id, name: v('--name'), status: 'busy', cwd: process.cwd(), startedAt: Date.now() }); console.log('backgrounded · ' + n + ' · ' + v('--name')); }
save();`;

export async function world(opts = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'factory-v2-')); const home = path.join(root, 'home'); const bin = path.join(root, 'bin');
  const old = { ...process.env };
  mkdirSync(bin); mkdirSync(home);
  writeFileSync(path.join(bin, 'fake.cjs'), FAKE);
  writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, 'fake.cjs')}" "$@"\n`); chmodSync(path.join(bin, 'claude'), 0o755);
  writeFileSync(path.join(bin, 'claude.cmd'), `@"${process.execPath}" "${path.join(bin, 'fake.cjs')}" %*\r\n`);
  const state = path.join(root, 'claude.json'); writeFileSync(state, '{"calls":[],"agents":[]}');
  Object.assign(process.env, { PATH: `${bin}${path.delimiter}${process.env.PATH}`, FAKE_CLAUDE: state, FACTORY_HOME: home, FACTORY_USER_SETTINGS: path.join(root, 'settings.json'), FACTORY_CLAUDE_CONFIG: path.join(root, 'claude-config.json'),
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_NOSYSTEM: '1' });
  delete process.env.FACTORY_SESSION; delete process.env.FACTORY_STATUS_DIR; delete process.env.FACTORY_DIR;
  const T = {};
  for (const m of ['item', 'gates', 'proof', 'preview', 'ship', 'act', 'approvals', 'guard', 'launch', 'machines', 'tick', 'news', 'cleanup', 'swarm', 'overlap', 'setup', 'profile', 'install', 'wake', 'interview', 'heartbeat', 'status', 'inbox', 'slot', 'watch-prs', 'browser-check', 'remote', 'agents']) T[m.replace(/-(\w)/g, (_, c) => c.toUpperCase())] = await importTool(`${m}.mjs`);

  T.install.installUserHeartbeat({ home });

  const repo = (name, files, setup) => {
    const bare = path.join(root, 'remotes', `${name}.git`); const dir = path.join(root, name);
    mkdirSync(bare, { recursive: true }); sh(bare, 'init', '-q', '--bare', '-b', 'main'); sh(root, 'clone', '-q', bare, dir); sh(dir, 'checkout', '-q', '-B', 'main');
    for (const [f, t] of Object.entries(files)) put(dir, f, t);
    T.profile.writeProfileVersion(dir, { schema: 1, repo: name, version: 1, categories: [], bindings: [], owner_only: [], denied: [], resources: [], checks: [], role_grants: {} });
    put(dir, '.factory/setup.json', JSON.stringify({ schema: 1, repo: name, approved_by: 'owner', approved_at: '2026-12-28T12:00:00Z', ...setup }));
    commit(dir, 'start'); sh(dir, 'push', '-q', '-u', 'origin', 'main'); sh(dir, 'remote', 'set-head', 'origin', 'main');
    T.item.registerRepo(home, name, dir);
    return { dir, bare };
  };
  const fake = () => JSON.parse(readFileSync(state, 'utf8'));
  return { root, home, T, repo, fake, copyNext: (how) => { const s = fake(); s.copy = how; writeFileSync(state, JSON.stringify(s)); },
    trust: (...dirs) => writeFileSync(process.env.FACTORY_CLAUDE_CONFIG, JSON.stringify({ projects: Object.fromEntries(dirs.map((d) => [d.replace(/\\/g, '/'), { hasTrustDialogAccepted: true }])) })),
    setAgents: (fn) => { const s = fake(); fn(s.agents); writeFileSync(state, JSON.stringify(s)); }, REPO_ROOT,
    done: () => { for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k]; Object.assign(process.env, old); rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }, existsSync, ...opts };
}

const feed = (root) => path.join(root, 'feed').replace(/\\/g, '/');
/** api exports a limit; ui shows it through the api's preview package. */
export function twoRepos(w, { mode = 'auto', consequential = [], releases = [] } = {}) {
  mkdirSync(path.join(w.root, 'feed'), { recursive: true });
  const ship = { mode, merge: { method: 'direct', target: 'main', votes: 0 }, releases };
  const node = (js) => `node -e "${js}"`;
  const api = w.repo('api', {
    'CLAUDE.md': 'Keep limits in limit.cjs.\n', 'limit.cjs': 'module.exports = { hours: 0 };\n', 'pay.cjs': 'module.exports = 1;\n', 'old.test.cjs': 'process.exit(0)\n', '.gitignore': 'dist/\nnode_modules/\n.env\n',
  }, { tests: { levels: ['unit', 'service', 'e2e'], full: 'node old.test.cjs', prepare: null }, core_flows: [{ name: 'booking' }], consequential, shipping: ship,
    preview: { build: 'node --check limit.cjs', publish: node(`require('fs').copyFileSync('limit.cjs','${feed(w.root)}/api-'+process.env.FACTORY_PREVIEW_VERSION+'.cjs')`), consume: '' } });
  const ui = w.repo('ui', { 'AGENTS.md': 'Plain text only.\n', 'show.cjs': 'module.exports = () => "none";\n', 'old.test.cjs': 'process.exit(0)\n', '.gitignore': 'api.cjs\n' },
    { tests: { levels: ['unit', 'service', 'e2e'], full: 'node old.test.cjs', prepare: null }, shipping: { ...ship, releases: [] }, preview: { build: 'node -e "require(\'./api.cjs\')"', publish: '', consume: node(`require('fs').copyFileSync('${feed(w.root)}/api-'+process.env.FACTORY_PREVIEW_API+'.cjs','api.cjs')`) } });
  return { api, ui };
}
export function writeSpec(w, id, patch = {}) {
  const item = w.T.item.loadItem(w.home, id); const repo_rules = [];
  for (const r of item.repos) for (const [file, sha256] of Object.entries(w.T.gates.ruleFiles(r, w.T.setup.loadSetup(r.dir).setup))) repo_rules.push({ repo: r.name, file, sha256, how: 'followed' });
  const spec = { rules: [
    { id: 'cutoff', text: 'The limit is 24 hours.', tests: [{ repo: 'api', level: 'unit', file: 'limit.test.cjs', command: 'node limit.test.cjs', existing: false, looked_in: '*.test.cjs' }] },
    ...(item.repos.length > 1 ? [{ id: 'shown', text: 'The page shows the limit.', tests: [{ repo: 'ui', level: 'unit', file: 'show.test.cjs', command: 'node show.test.cjs', existing: false, looked_in: '*.test.cjs' }] }] : []),
  ], repo_rules, core_flow: null, consequential: [], ...patch };
  put(w.T.item.itemDir(w.home, id), 'spec.md', `# Spec\n\n\`\`\`json\n${JSON.stringify(spec, null, 2)}\n\`\`\`\n`);
  return spec;
}
export async function approveSpec(w, id) {
  await w.T.gates.review(w.home, id, 'spec', { by: `${id}-r0-${Math.random().toString(36).slice(2, 7)}`, verdict: 'pass', findings: 'tried to break it' });
  await w.T.gates.ownerOk(w.home, id, 'spec', { expect: w.T.gates.subject(w.home, id, 'spec'), words: 'yes' });
}
/** Launch a worker in a repo, build the change, push it. */
export async function buildIn(w, id, repo, files) {
  const name = `${id}-${repo}`;
  const s = w.T.item.loadSession(w.home, id, name) || await w.T.launch.launch(w.home, id, { role: 'worker', name, repos: [repo], parent: `${id}-coord`, untrustedOk: true });
  for (const [f, t] of Object.entries(files)) put(s.trees[repo], f, t);
  commit(s.trees[repo], 'work');
  await w.T.act.push(w.home, id, { by: name, repo });
  return s;
}
export const GOOD = {
  api: { 'limit.cjs': 'module.exports = { hours: 24 };\n', 'limit.test.cjs': "if (require('./limit.cjs').hours !== 24) process.exit(1);\n" },
  ui: { 'show.cjs': "module.exports = () => `up to ${require('./api.cjs').hours} hours before`;\n", 'show.test.cjs': "if (require('./show.cjs')() !== 'up to 24 hours before') process.exit(1);\n" },
};
export function breaks(w, id, by) {
  const d = path.join(w.T.item.itemDir(w.home, id), 'scratch', by);
  put(d, 'cutoff.api.patch', '--- a/limit.cjs\n+++ b/limit.cjs\n@@ -1 +1 @@\n-module.exports = { hours: 24 };\n+module.exports = { hours: 20 };\n');
  put(d, 'shown.ui.patch', "--- a/show.cjs\n+++ b/show.cjs\n@@ -1 +1 @@\n-module.exports = () => `up to ${require('./api.cjs').hours} hours before`;\n+module.exports = () => 'soon';\n");
}
export async function passCommit(w, id, n = 1, flags = []) {
  const G = w.T.gates;
  await G.request(w.home, id, 'commit', { by: `${id}-api` });
  if (w.T.item.loadItem(w.home, id).repos.length > 1) await w.T.preview.runPreview(w.home, id, { by: `${id}-rev${n}` });
  breaks(w, id, `${id}-rev${n}`);
  const p = await w.T.proof.runProof(w.home, id, { by: `${id}-rev${n}` });
  await G.review(w.home, id, 'commit', { by: `${id}-rev${n}`, verdict: 'pass', findings: 'ok', flags });
  await G.decide(w.home, id, 'commit', { by: `${id}-gate${n}`, verdict: 'pass' });
  return p;
}
