#!/usr/bin/env node
// A repo's setup: <repo>/.factory/setup.json. It says how this repo ships, what is consequential, how it is tested,
// and which platform it lives on. It is read from a merged ref (never from a working tree), so a session that edits
// the file on its own branch changes nothing. Shipping defaults to the strict version: the owner approves each merge
// and release until the setup says `auto` (D77).
import { mkdirSync, writeFileSync } from 'node:fs';
import {
  cli, codedError, factoryDir, git, homeDir, parseArgs, path, print, readFileSync, str, tryGit, readJson, atomicWriteJson, existsSync, now, lf,
} from './lib/common.mjs';
import { sha256 } from './lib/fsutil.mjs';
import { pathToFileURL } from 'node:url';

export const SETUP_FILE = '.factory/setup.json';
export const ADAPTER_FILE = '.factory/adapter.mjs';
export const DEFAULTS = Object.freeze({
  platform: 'github',
  rule_files: [],
  protected: ['.factory/**', '.claude/**', 'CLAUDE.md', '**/CLAUDE.md', 'AGENTS.md', '**/AGENTS.md'],
  tests: { levels: ['unit', 'service', 'e2e'], full: null, prepare: null },
  core_flows: [],
  consequential: [],
  shipping: { mode: 'owner', merge: { method: 'pr', target: 'main', votes: 0 }, releases: [] },
  preview: null,
  guard: { deny: [] },
  cleanup: { disposable: ['node_modules/**', '**/node_modules/**', 'dist/**', 'build/**', 'bin/**', 'obj/**', '**/bin/**', '**/obj/**', 'coverage/**'] },
  screens: { hosts: [] },
  grants: { coordinator: ['C'], worker: ['A', 'B', 'E'], integrator: ['A', 'B', 'E'], reviewer: ['A', 'E'], helper: ['C'] },
});
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const merge = (a, b) => { const o = structuredClone(a); for (const [k, v] of Object.entries(b || {})) o[k] = isObj(v) && isObj(o[k]) ? merge(o[k], v) : v; return o; };

export function validateSetup(s) {
  const e = [];
  const strings = (v, at) => { if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x.trim())) e.push(`${at}: must be a list of non-empty strings`); };
  if (!isObj(s)) return { ok: false, errors: ['setup must be an object'] };
  if (s.schema !== 1) e.push('schema: must be 1');
  for (const k of Object.keys(s)) if (!(k in DEFAULTS) && !['schema', 'repo', 'approved_by', 'approved_at'].includes(k)) e.push(`${k}: unknown key`);
  if (typeof s.repo !== 'string' || !s.repo) e.push('repo: required');
  if (s.approved_by !== 'owner') e.push('approved_by: must be "owner" (the owner confirms the whole setup)');
  if (Number.isNaN(Date.parse(s.approved_at))) e.push('approved_at: must be a date');
  strings(s.rule_files, 'rule_files'); strings(s.protected, 'protected');
  if (!(s.protected || []).includes('.factory/**')) e.push('protected: must keep .factory/**');
  strings(s.tests?.levels, 'tests.levels');
  if ((s.tests?.levels || []).length < 1) e.push('tests.levels: at least one level, lowest first');
  if (typeof s.tests?.full !== 'string' || !s.tests.full) e.push('tests.full: the command that runs the full test suite is required');
  if (!Array.isArray(s.core_flows) || s.core_flows.some((f) => !f?.name)) e.push('core_flows: each needs a name');
  if (!Array.isArray(s.consequential) || s.consequential.some((c) => !c?.name || !Array.isArray(c.paths))) e.push('consequential: each needs a name and paths (a list, may be empty)');
  if (!['owner', 'auto'].includes(s.shipping?.mode)) e.push('shipping.mode: owner or auto');
  if (!['pr', 'direct'].includes(s.shipping?.merge?.method)) e.push('shipping.merge.method: pr or direct');
  if (typeof s.shipping?.merge?.target !== 'string' || !/^[\w][\w./-]*$/.test(s.shipping.merge.target)) e.push('shipping.merge.target: a branch name');
  if (!Number.isInteger(s.shipping?.merge?.votes) || s.shipping.merge.votes < 0) e.push('shipping.merge.votes: a whole number');
  if (s.shipping?.merge?.method === 'direct' && s.shipping.merge.votes > 0) e.push('shipping.merge: votes need method pr');
  const names = new Set();
  for (const r of Array.isArray(s.shipping?.releases) ? s.shipping.releases : [null]) {
    if (r === null) { e.push('shipping.releases: must be a list'); break; }
    if (!r.name || typeof r.command !== 'string' || typeof r.owner !== 'boolean') e.push('shipping.releases: each needs a name, a command, and owner (true or false)');
    if (names.has(r?.name)) e.push(`shipping.releases: ${r.name} is listed twice`);
    names.add(r?.name);
  }
  if (s.preview !== null) for (const k of ['build', 'publish', 'consume']) if (typeof s.preview?.[k] !== 'string') e.push(`preview.${k}: a command (or "" when not needed)`);
  for (const p of s.guard?.deny || []) { try { new RegExp(p, 'i'); } catch { e.push(`guard.deny: ${JSON.stringify(p)} is not a valid pattern`); } }
  for (const [role, cats] of Object.entries(s.grants || {})) {
    if (!Array.isArray(cats)) { e.push(`grants.${role}: a list`); continue; }
    for (const c of cats) if (['K', 'L', 'M'].includes(c)) e.push(`grants.${role}: ${c} can never be granted to a session`);
    if (role === 'orchestrator' && cats.length) e.push('grants.orchestrator: the orchestrator only orchestrates; it holds nothing');
  }
  return { ok: e.length === 0, errors: e };
}

export function normalizeSetup(raw) {
  const s = merge(DEFAULTS, raw);
  const v = validateSetup(s);
  if (!v.ok) throw codedError('INVALID_SETUP', v.errors.join('; '), { errors: v.errors });
  return s;
}

/**
 * Where setup may be read from: the remote's merged branches, then its factory/adopt (a setup that isn't merged yet). The first that
 * holds the file wins. Never a local branch: any session can make one of those.
 */
export function setupRefs(repoDir, remote = 'origin') {
  const head = tryGit(repoDir, ['symbolic-ref', '-q', '--short', `refs/remotes/${remote}/HEAD`]);
  return [...(head.code === 0 ? [`refs/remotes/${head.out}`] : []), ...['main', 'master', 'gate', 'staging', 'develop', 'factory/adopt'].map((n) => `refs/remotes/${remote}/${n}`)];
}
export const showFile = (repoDir, ref, file) => { const r = tryGit(repoDir, ['show', `${ref}:${file}`]); return r.code === 0 ? r.raw : null; };

export function loadSetup(repoDir, { remote = 'origin' } = {}) {
  for (const ref of setupRefs(repoDir, remote)) {
    const text = showFile(repoDir, ref, SETUP_FILE);
    if (text === null) continue;
    let raw;
    try { raw = JSON.parse(text); } catch (err) { throw codedError('INVALID_SETUP', `${ref}:${SETUP_FILE} is not JSON: ${err.message}`); }
    return { ref, commit: git(repoDir, ['rev-parse', ref]), setup: normalizeSetup(raw) };
  }
  throw codedError('NOT_SET_UP', `${repoDir} has no ${SETUP_FILE} on its remote's main branch or factory/adopt: run the setup-repo skill first, and push`);
}

/** Copy the repo's .factory from its setup ref into dir, so the profile tools read exactly what was merged. */
export function exportFactory(repoDir, ref, dir) {
  for (const f of git(repoDir, ['ls-tree', '-r', '--name-only', ref, '--', '.factory']).split('\n').filter(Boolean)) {
    const out = path.join(dir, ...f.split('/'));
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, showFile(repoDir, ref, f));
  }
  return dir;
}

// ---------- the adapter ----------

const approvalsFile = (home) => path.join(homeDir(home), 'machine', 'adapters.json');

/** The platform adapter's text: the repo's own .factory/adapter.mjs, else the one shipped for its platform. */
export function adapterSource(repoDir, { ref, setup }) {
  const own = showFile(repoDir, ref, ADAPTER_FILE);
  if (own !== null) return { text: lf(own), own: true };
  const file = path.join(factoryDir(), 'adapters', `${setup.platform}.mjs`);
  if (!/^[a-z0-9-]+$/.test(setup.platform) || !existsSync(file)) throw codedError('NO_ADAPTER', `no adapter for platform ${setup.platform}: setup writes one to ${ADAPTER_FILE}`);
  return { text: lf(readFileSync(file, 'utf8')), own: false, file };
}
/** The owner has read this exact text. A changed adapter needs reading again (one approval per machine). */
export function approveAdapter(repoDir, { home, hash } = {}) {
  const s = loadSetup(repoDir);
  const { text, own } = adapterSource(repoDir, s);
  const h = sha256(text);
  if (hash !== h) throw codedError('ADAPTER_CHANGED', `the adapter's hash is ${h}, not ${hash}: show the owner the current text first`);
  const a = readJson(approvalsFile(home), {});
  a[s.setup.repo] = { sha256: h, own, at: now() };
  atomicWriteJson(approvalsFile(home), a);
  return a[s.setup.repo];
}
export async function loadAdapter(repoDir, { home } = {}) {
  const s = loadSetup(repoDir);
  const { text, own, file } = adapterSource(repoDir, s);
  if (!own) return import(pathToFileURL(file).href);
  const h = sha256(text);
  if (readJson(approvalsFile(home), {})[s.setup.repo]?.sha256 !== h) {
    throw codedError('ADAPTER_NOT_APPROVED', `${s.setup.repo}'s ${ADAPTER_FILE} (${h.slice(0, 12)}) was not read and approved on this machine: setup.mjs adapter shows it, setup.mjs approve-adapter --hash records the owner's yes`);
  }
  const out = path.join(homeDir(home), 'machine', 'adapters', `${s.setup.repo}-${h}.mjs`);
  if (!existsSync(out) || sha256(readFileSync(out, 'utf8')) !== h) { mkdirSync(path.dirname(out), { recursive: true }); writeFileSync(out, text); }
  return import(pathToFileURL(out).href);
}

cli(import.meta.url, 'setup', (argv) => {
  const { pos: [cmd, arg], flags } = parseArgs(argv);
  if (cmd === 'validate') { print(normalizeSetup(JSON.parse(readFileSync(arg, 'utf8')))); return 0; }
  if (cmd === 'show') { print(loadSetup(arg)); return 0; }
  if (cmd === 'adapter') { const s = loadSetup(arg); const a = adapterSource(arg, s); print(`${a.text}\n// sha256 ${sha256(a.text)} (${a.own ? 'written for this repo' : 'shipped with the factory'})`); return 0; }
  if (cmd === 'approve-adapter') { print(approveAdapter(arg, { home: str(flags.home), hash: str(flags.hash) })); return 0; }
  console.error('usage: setup.mjs validate <file> | show <repo> | adapter <repo> | approve-adapter <repo> --hash <sha256> [--home H]');
  return 2;
});
