#!/usr/bin/env node
// Two small sample repos with local remotes, set up and registered, to try the item flow for real. This script starts nothing and
// costs nothing. The sessions the orchestrator then starts are real and do.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { cli, factoryDir, git, homeDir, parseArgs, path, print, readConfig, str, writeConfig } from './lib/common.mjs';
import { registerRepo } from './item.mjs';
import { writeProfileVersion } from './profile.mjs';
import { attend } from './launch.mjs';

const API = { 'CLAUDE.md': 'Limits live in limit.cjs. No dependencies.\n', 'limit.cjs': '// Hours before a session when cancelling closes.\nmodule.exports = { cancelHours: 0 };\n', 'test/limit.test.cjs': "const test = require('node:test');\nconst assert = require('node:assert');\ntest('the limit is a number', () => assert.equal(typeof require('../limit.cjs').cancelHours, 'number'));\n", '.gitignore': 'node_modules/\n' };
const UI = { 'CLAUDE.md': 'Plain words on every screen. No dependencies.\n', 'page.cjs': "// `api` is the limits module the api repo publishes.\nmodule.exports = (api) => `Cancel any time.`;\n", 'test/page.test.cjs': "const test = require('node:test');\nconst assert = require('node:assert');\ntest('the page has text', () => assert.ok(require('../page.cjs')({ cancelHours: 0 }).length));\n", '.gitignore': 'node_modules/\napi.cjs\n' };

export async function sample(home, { reset = false } = {}) {
  const root = path.join(homeDir(home), 'sample'); const feed = path.join(root, 'feed').replace(/\\/g, '/');
  if (reset) { rmSync(root, { recursive: true, force: true }); const { repos } = readConfig(home); delete repos['sample-api']; delete repos['sample-ui']; writeConfig(home, { repos }); }
  if (existsSync(root)) return { root, already: true };
  mkdirSync(feed, { recursive: true });
  const cp = (a, b) => `node -e "require('fs').copyFileSync(${a},${b})"`;
  const preview = { 'sample-api': { build: 'node --check limit.cjs', publish: cp("'limit.cjs'", `'${feed}/api-'+process.env.FACTORY_PREVIEW_VERSION+'.cjs'`), consume: '' },
    'sample-ui': { build: 'node -e "require(\'./page.cjs\')(require(\'./api.cjs\'))"', publish: '', consume: cp(`'${feed}/api-'+process.env.FACTORY_PREVIEW_SAMPLE_API+'.cjs'`, "'api.cjs'") } };
  for (const [name, files] of [['sample-api', API], ['sample-ui', UI]]) {
    const bare = path.join(root, 'remotes', `${name}.git`); const dir = path.join(root, name);
    mkdirSync(bare, { recursive: true }); git(bare, ['init', '-q', '--bare', '-b', 'main']); mkdirSync(dir); git(dir, ['init', '-q', '-b', 'main']); git(dir, ['remote', 'add', 'origin', bare]);
    const put = (f, t) => { const p = path.join(dir, f); mkdirSync(path.dirname(p), { recursive: true }); writeFileSync(p, t); };
    for (const [f, t] of Object.entries(files)) put(f, t);
    writeProfileVersion(dir, { schema: 1, repo: name, version: 1, categories: [], bindings: [], owner_only: [], denied: [], resources: [], checks: [], role_grants: {} });
    put('.factory/setup.json', `${JSON.stringify({ schema: 1, repo: name, approved_by: 'owner', approved_at: new Date().toISOString(), tests: { levels: ['unit', 'service', 'e2e'], full: 'node --test', prepare: null }, preview: preview[name], shipping: { mode: 'auto', merge: { method: 'direct', target: 'main', votes: 0 }, releases: [] } }, null, 2)}\n`);
    git(dir, ['add', '-A']); git(dir, ['-c', 'user.name=factory', '-c', 'user.email=factory@localhost', 'commit', '-q', '-m', 'sample']); git(dir, ['push', '-q', '-u', 'origin', 'main']);
    registerRepo(home, name, dir);
  }
  await attend(home);
  return { root };
}
cli(import.meta.url, 'sample', async (argv) => {
  const { flags } = parseArgs(argv); const home = str(flags.home); const r = await sample(home, { reset: flags.reset === true });
  const t = (x) => `node "${path.join(factoryDir(), 'tools', x)}"`; const gitName = spawnSync('git', ['config', '--global', 'user.name'], { encoding: 'utf8' }).stdout.trim();
  print(`${r.already ? 'The sample is already here' : 'Sample ready'}: ${r.root}
${gitName ? '' : 'Set a global git user.name and user.email first: sessions commit with it.\n'}
1. Once per machine:  ${t('install.mjs')} --user-guard --home "${homeDir(home)}"
   and  ${t('install.mjs')} --user-heartbeat --home "${homeDir(home)}"
2. Keep the loop running, through restarts too:  ${t('autostart.mjs')} install --home "${homeDir(home)}"
3. Open claude in ${homeDir(home)}, accept the trust prompt, and exit.
4. Open claude in ${path.join(homeDir(home), 'orchestrator')}, run /orchestrator, and say:
   "Clients can cancel up to 24 hours before a session. Change the limit in sample-api, and have the page in sample-ui say so."
5. Watch ${path.join(homeDir(home), 'swarm.html')}. You approve the spec. The rest should reach main by itself.

It worked if both remotes' main has the change, and items/<item>/gates.jsonl shows a reviewed spec, a passed preview, a
passed proof, and three different names at the commit gate. Start over with --reset. This runs real sessions and costs money.`);
  return 0;
});
