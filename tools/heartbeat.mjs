#!/usr/bin/env node
// Heartbeat hook. Registered (tools/install.mjs --with-heartbeat) as a PostToolUse hook and as a
// UserPromptSubmit hook with --turn-start (marks the start of a turn). Reads the hook JSON on stdin and writes
// <FACTORY_STATUS_DIR>/<FACTORY_SESSION>.heartbeat.json = { updated, last_tool, turn_started }
// atomically. It records what the session last did; liveness comes from `claude agents --json`.
// Fixed rule (D48): a heartbeat never sends a message and never touches the status snapshot. Parents read
// heartbeat files only in restart and lease reconcile, never as a trigger.
// It must never fail the tool call: every path exits 0, and it writes nothing when the env
// vars are missing (a session not launched by the factory).
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { atomicWriteJson, readJson } from './lib/fsutil.mjs';

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function readStdin(timeoutMs = 2000) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) { resolve(''); return; }
    let data = '';
    const done = () => { clearTimeout(t); resolve(data); };
    const t = setTimeout(done, timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => { data += d; });
    process.stdin.on('end', done);
    process.stdin.on('error', done);
  });
}

export function heartbeat({ statusDir, name, input = {}, now = new Date(), turnStart = false }) {
  if (!statusDir || !name || !NAME_RE.test(name)) return null;
  const file = path.join(statusDir, `${name}.heartbeat.json`);
  let prev = null;
  try { prev = readJson(file, null); } catch { prev = null; }
  const at = now.toISOString();
  const event = input.hook_event_name;
  const newTurn = turnStart || event === 'UserPromptSubmit' || event === 'SessionStart';
  const hb = {
    updated: at,
    last_tool: newTurn ? (prev?.last_tool ?? null) : (typeof input.tool_name === 'string' ? input.tool_name : null),
    turn_started: newTurn || !prev?.turn_started ? at : prev.turn_started,
  };
  atomicWriteJson(file, hb);
  return hb;
}

async function main() {
  try {
    const raw = await readStdin();
    let input = {};
    try { input = raw.trim() ? JSON.parse(raw) : {}; } catch { input = {}; }
    heartbeat({
      statusDir: process.env.FACTORY_STATUS_DIR,
      name: process.env.FACTORY_SESSION,
      input,
      turnStart: process.argv.includes('--turn-start'),
    });
  } catch {
    // never fail the tool call
  }
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
