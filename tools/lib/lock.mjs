// Cross-process file lock and atomic JSON write. No dependencies.
//
// Lock: a file created with O_EXCL ('wx') holding {pid, at, token}. Waiters retry with
// jittered backoff. A lock is stale when its pid is not alive or it is older than staleMs.
// Breaking a stale lock is serialized by a second O_EXCL "breaker" file, and the breaker
// re-reads the lock and only removes it if it still carries the token judged stale, so two
// waiters can never both break (and one of them steal) a fresh lock.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const TRANSIENT = new Set(['EPERM', 'EBUSY', 'EACCES']);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Is pid a live process? EPERM means it exists but belongs to someone else. */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** Retry a sync fs operation on transient Windows errors (antivirus, open handles). */
export async function retryTransient(fn, { tries = 40, delay = 10 } = {}) {
  for (let i = 0; ; i++) {
    try {
      return fn();
    } catch (e) {
      if (!TRANSIENT.has(e.code) || i >= tries) throw e;
      await sleep(delay + Math.random() * delay * Math.min(i + 1, 8));
    }
  }
}

function readLockInfo(lockPath) {
  let text;
  let mtimeMs;
  try {
    text = fs.readFileSync(lockPath, 'utf8');
    mtimeMs = fs.statSync(lockPath).mtimeMs;
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    if (TRANSIENT.has(e.code)) return { unreadable: true };
    throw e;
  }
  try {
    const info = JSON.parse(text);
    return { ...info, mtimeMs, raw: text };
  } catch {
    return { partial: true, mtimeMs, raw: text };
  }
}

function isStale(info, staleMs, now = Date.now()) {
  if (!info || info.unreadable) return false;
  if (info.partial) return now - info.mtimeMs > Math.min(staleMs, 5000); // creator died mid-write
  if (now - (Number(info.at) || info.mtimeMs) > staleMs) return true;
  return !pidAlive(info.pid);
}

function tryCreate(file, content) {
  let fd;
  try {
    fd = fs.openSync(file, 'wx');
  } catch (e) {
    if (e.code === 'EEXIST' || TRANSIENT.has(e.code)) return false;
    throw e;
  }
  try {
    fs.writeSync(fd, content);
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

function tryBreak(lockPath, seen, staleMs) {
  const breaker = lockPath + '.break';
  const mine = JSON.stringify({ pid: process.pid, at: Date.now() });
  if (!tryCreate(breaker, mine)) {
    // A breaker that died mid-break leaves its file behind; clear it after a grace period.
    try {
      const st = fs.statSync(breaker);
      if (Date.now() - st.mtimeMs > 10000) fs.unlinkSync(breaker);
    } catch { /* gone or busy: try again later */ }
    return;
  }
  try {
    const now = readLockInfo(lockPath);
    if (now && now.raw === seen.raw && isStale(now, staleMs)) {
      try { fs.unlinkSync(lockPath); } catch { /* retried by caller */ }
    }
  } finally {
    try { fs.unlinkSync(breaker); } catch { /* best effort */ }
  }
}

/**
 * Run fn() while holding an exclusive cross-process lock on lockPath.
 * Throws code 'LOCK_TIMEOUT' if it can't get the lock within timeoutMs.
 */
export async function withLock(lockPath, fn, { timeoutMs = 60000, staleMs = 30000 } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const token = crypto.randomUUID();
  const content = JSON.stringify({ pid: process.pid, at: Date.now(), token });
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;
  for (;;) {
    if (tryCreate(lockPath, content)) break;
    const info = readLockInfo(lockPath);
    if (info && isStale(info, staleMs)) tryBreak(lockPath, info, staleMs);
    if (Date.now() > deadline) {
      const err = new Error(`timed out waiting for lock ${lockPath}`);
      err.code = 'LOCK_TIMEOUT';
      throw err;
    }
    attempt++;
    await sleep(2 + Math.random() * Math.min(5 * attempt, 50));
  }
  try {
    return await fn();
  } finally {
    // Remove only our own lock (it may have been broken as stale if we were extremely slow).
    await retryTransient(() => {
      try {
        const cur = fs.readFileSync(lockPath, 'utf8');
        if (cur === content) fs.unlinkSync(lockPath);
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
    }).catch(() => {});
  }
}

/** Write text to file atomically: temp file in the same dir, fsync, rename (retried). */
export async function writeFileAtomic(file, text) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    await retryTransient(() => fs.renameSync(tmp, file), { tries: 60 });
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

export async function writeJsonAtomic(file, value) {
  return writeFileAtomic(file, JSON.stringify(value, null, 2) + '\n');
}

/** Read a file, retrying transient errors; returns null if it doesn't exist. */
export async function readFileRetry(file) {
  return retryTransient(() => {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  });
}

/** Append text to a file, retrying transient errors. */
export async function appendRetry(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return retryTransient(() => fs.appendFileSync(file, text));
}
