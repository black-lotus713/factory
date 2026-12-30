// Shared by the item tools (v2): paths, arguments, git, and shell commands. No dependencies.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { codedError, DEFAULT_HOME, readJson, readJsonl, appendLine, atomicWriteJson } from './fsutil.mjs';

export const factoryDir = () => path.resolve(process.env.FACTORY_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..'));
export const homeDir = (home) => path.resolve(home || process.env.FACTORY_HOME || DEFAULT_HOME);
export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const lf = (t) => String(t).replace(/\r\n/g, '\n');
export const now = () => new Date().toISOString();

export function assertName(n, what = 'name') {
  if (typeof n !== 'string' || !NAME_RE.test(n) || n.includes('..')) throw codedError('BAD_NAME', `invalid ${what}: ${JSON.stringify(n)}`);
  return n;
}

/** --flag value, --flag (true), a repeated flag => list; the rest positional. Everything after a bare -- is `rest`. */
export function parseArgs(argv) {
  const cut = argv.indexOf('--');
  const rest = cut >= 0 ? argv.slice(cut + 1) : [];
  const args = cut >= 0 ? argv.slice(0, cut) : argv;
  const pos = []; const flags = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const k = a.slice(2); const n = args[i + 1];
    let v = true;
    if (n !== undefined && !n.startsWith('--')) { v = n; i++; }
    flags[k] = k in flags ? [].concat(flags[k], v) : v;
  }
  return { pos, flags, rest };
}
export const str = (v) => (typeof v === 'string' ? v : undefined);
export const list = (v) => (v === undefined || v === true ? [] : [].concat(v).flatMap((x) => String(x).split(',')).map((x) => x.trim()).filter(Boolean));

/** Run a CLI main when the module is the script. Errors print as `<tool>: CODE: message`, exit 1. */
export function cli(metaUrl, tool, main) {
  if (!process.argv[1] || metaUrl !== pathToFileURL(path.resolve(process.argv[1])).href) return;
  Promise.resolve().then(() => main(process.argv.slice(2))).then((c) => { process.exitCode = c ?? 0; }, (err) => {
    console.error(`${tool}: ${err.code ? `${err.code}: ` : ''}${err.message}`);
    process.exitCode = 1;
  });
}
export const print = (v) => console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2));

export function tryGit(cwd, args, opts = {}) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, ...opts });
  if (r.error) throw codedError('GIT_FAILED', `git ${args[0]} in ${cwd}: ${r.error.message}`);
  return { code: r.status, out: (r.stdout || '').replace(/\s+$/, ''), err: (r.stderr || '').trim(), raw: r.stdout || '' };
}
export function git(cwd, args, opts) {
  const r = tryGit(cwd, args, opts);
  if (r.code !== 0) throw codedError('GIT_FAILED', `git ${args.join(' ')} failed in ${cwd}: ${r.err || r.out}`);
  return r.out;
}
export const sha = (cwd, ref) => { const r = tryGit(cwd, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]); return r.code === 0 ? r.out : null; };
export const isAncestor = (cwd, a, b) => tryGit(cwd, ['merge-base', '--is-ancestor', a, b]).code === 0;
/** The remote's own answer for a branch (not the local tracking copy), or null when the branch isn't there. */
export function remoteSha(cwd, remote, branch) {
  const out = git(cwd, ['ls-remote', '--heads', remote, `refs/heads/${branch}`]);
  return out ? out.split(/\s+/)[0] : null;
}
export const changedFiles = (cwd, a, b) => git(cwd, ['diff', '--name-only', '-z', `${a}...${b}`]).split('\0').filter(Boolean);

/** Run one configured command line through the platform's shell. Never throws on a non-zero exit. */
export function shell(command, { cwd, env = {}, timeoutMs = 60 * 60 * 1000, input } = {}) {
  // cmd /c turns the 9009 of a program that doesn't exist into 1, the same as a failing test: pass the real code on.
  const line = process.platform === 'win32' ? `${command} & call exit %^errorlevel%` : command;
  const r = spawnSync(line, { cwd, shell: true, encoding: 'utf8', windowsHide: true, timeout: timeoutMs, input,
    maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...env } });
  const text = `${r.stdout || ''}${r.stderr || ''}`;
  return { code: r.status ?? -1, out: (r.stdout || '').trim(), text, tail: text.slice(-1500).trim(), error: r.error?.message ?? null };
}
/** Exit codes that mean "the command could not be run", which is never evidence about the code under test. */
export const couldNotRun = (r) => r.error !== null || [126, 127, 9009].includes(r.code);

/** Glob match on forward-slash paths: ** any depth, * within a segment, ? one character. */
export function globMatch(glob, file) {
  const re = String(glob).replace(/\\/g, '/').replace(/[.+^${}()|[\]]/g, '\\$&')
    .replace(/\*\*\/|\*\*|\*|\?/g, (m) => ({ '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*', '?': '[^/]' }[m]));
  return new RegExp(`^${re}$`, 'i').test(String(file).replace(/\\/g, '/'));
}

// ---------- this machine ----------

export const configPath = (home) => path.join(homeDir(home), 'machine', 'config.json');
/** { machine, share, primary, repos: { name: dir } }. A home with no config is a one-machine factory. */
export function readConfig(home) {
  return { machine: 'local', share: null, primary: null, repos: {}, ...readJson(configPath(home), {}) };
}
export function writeConfig(home, patch) {
  const c = { ...readConfig(home), ...patch };
  atomicWriteJson(configPath(home), c);
  return c;
}
/**
 * Has the owner accepted Claude Code's trust prompt for this repo folder on this machine? Null when that can't be told.
 * A trusted parent folder isn't enough: a session given the repo is still refused.
 */
export function repoTrusted(dir, { configFile = process.env.FACTORY_CLAUDE_CONFIG || path.join(os.homedir(), '.claude.json') } = {}) {
  let projects = null; try { projects = JSON.parse(readFileSync(configFile, 'utf8')).projects; } catch { /* none, or being written */ }
  if (!projects || typeof projects !== 'object') return null;
  const norm = (p) => { const x = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, ''); return process.platform === 'win32' ? x.toLowerCase() : x; };
  return Object.entries(projects).some(([k, v]) => v?.hasTrustDialogAccepted === true && norm(k) === norm(dir));
}
export const trustSteps = (dir) => `open claude once in ${dir}, accept the trust prompt, and exit`;
export const isPrimary = (cfg) => !cfg.share || cfg.primary === cfg.machine;

export { existsSync, readFileSync, path, codedError, readJson, readJsonl, appendLine, atomicWriteJson };
