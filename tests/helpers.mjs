// Shared helpers for the factory self-test. No dependencies.
import { mkdtemp, rm, cp, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(TESTS_DIR, '..');
export const FIXTURES_DIR = path.join(TESTS_DIR, 'fixtures');

/** file:// URL string of a module under tools/, for imports from child scripts. */
export function toolUrl(name) {
  return pathToFileURL(path.join(REPO_ROOT, 'tools', name)).href;
}

/** Import a module under tools/ (the real module under test). */
export function importTool(name) {
  return import(toolUrl(name));
}

/** New empty temp dir under os.tmpdir(). */
export async function makeTmp(prefix = 'factory-test-') {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

/** Remove a dir tree; tolerant of Windows file locks. */
export async function cleanup(dir) {
  if (!dir) return;
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

/** Recursive copy of a directory. */
export async function copyDir(src, dst) {
  await cp(src, dst, { recursive: true, force: true });
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll until predicate() is truthy or timeout; throws on timeout. */
export async function waitFor(predicate, { timeout = 30000, interval = 5, what = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(interval);
  }
}

/** Write a child script into dir and return its path. */
export async function writeScript(dir, name, source) {
  const p = path.join(dir, name);
  await writeFile(p, source, 'utf8');
  return p;
}

/**
 * Spawn `node script ...args`. Returns { child, done } where done resolves to
 * { code, signal, stdout, stderr } when the process exits.
 */
export function spawnNode(script, args = [], opts = {}) {
  const child = spawn(process.execPath, [script, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    ...opts,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => (stdout += d));
  child.stderr.on('data', (d) => (stderr += d));
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { child, done };
}

export function lines(text) {
  return text.split(/\r?\n/).filter((l) => l.trim() !== '');
}

export { existsSync, path };
