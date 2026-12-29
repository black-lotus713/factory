// File helpers shared by the factory tools. Zero dependencies, synchronous on purpose:
// the tools are short-lived CLIs and hooks, and sync I/O keeps write ordering obvious.
import {
  openSync, writeSync, fsyncSync, closeSync, renameSync, unlinkSync, readFileSync,
  appendFileSync, mkdirSync, existsSync,
} from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

/** Where the factory keeps its state unless FACTORY_HOME or --home says otherwise. */
export const DEFAULT_HOME = process.platform === 'win32' ? 'C:\\factory-home' : path.join(os.homedir(), 'factory-home');

const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

/** Block the thread for ms milliseconds (no busy loop). */
export function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, ms));
}

/** Run fn, retrying on Windows sharing errors (EPERM/EBUSY/EACCES) with backoff. */
export function retrySharing(fn, { tries = 40, delay = 10 } = {}) {
  for (let i = 0; ; i++) {
    try {
      return fn();
    } catch (err) {
      if (!RETRY_CODES.has(err.code) || i >= tries - 1) throw err;
      sleepSync(Math.min(250, delay * (i + 1)) + Math.floor(Math.random() * delay));
    }
  }
}

/**
 * Write a file atomically: write a temp file in the same directory, fsync it, then
 * rename it over the target. A process killed mid-write leaves the old file whole
 * (and at worst a stray *.tmp file). Rename retries on Windows sharing errors.
 */
export function atomicWrite(file, data) {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  const fd = openSync(tmp, 'wx');
  try {
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    retrySharing(() => renameSync(tmp, file));
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

/** Write JSON (pretty, trailing newline) atomically. */
export function atomicWriteJson(file, value) {
  atomicWrite(file, JSON.stringify(value, null, 2) + '\n');
}

/**
 * Append one line (a string, or a value serialised as JSON) to a file, creating
 * parent dirs. One appendFileSync call per line, so concurrent appenders don't interleave
 * within a line on local filesystems.
 */
export function appendLine(file, line) {
  mkdirSync(path.dirname(file), { recursive: true });
  const text = typeof line === 'string' ? line : JSON.stringify(line);
  if (text.includes('\n')) throw new Error('appendLine: line must not contain a newline');
  retrySharing(() => appendFileSync(file, text + '\n', 'utf8'));
}

/**
 * Read a JSON Lines file. Missing file => []. Blank lines are skipped. A trailing line
 * that does not parse (a write cut off mid-line) is ignored; a bad line elsewhere throws.
 */
export function readJsonl(file) {
  if (!existsSync(file)) return [];
  const raw = retrySharing(() => readFileSync(file, 'utf8'));
  const parts = raw.split(/\r?\n/);
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const line = parts[i].trim();
    if (!line) continue;
    try {
      out.push(JSON.parse(line));
    } catch (err) {
      const rest = parts.slice(i + 1).some((p) => p.trim() !== '');
      if (rest) {
        const e = new Error(`${file}: line ${i + 1} is not valid JSON`);
        e.code = 'BAD_JSONL';
        throw e;
      }
    }
  }
  return out;
}

/** Read and parse a JSON file; missing file => fallback. */
export function readJson(file, fallback = null) {
  if (!existsSync(file)) return fallback;
  return JSON.parse(retrySharing(() => readFileSync(file, 'utf8')));
}

/** sha256 hex of a string or Buffer. */
export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** sha256 hex of a file's bytes. */
export function sha256File(file) {
  return sha256(retrySharing(() => readFileSync(file)));
}

/** Error with a code (and optional extra fields). */
export function codedError(code, message, extra = {}) {
  const e = new Error(message);
  e.code = code;
  Object.assign(e, extra);
  return e;
}
