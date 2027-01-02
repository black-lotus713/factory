// An item seen from another machine (D86). Gates and ship decisions need the item's own branches, so its own machine works them out and
// writes them beside its mirror, as view.json. This is for showing only: an approval is always checked against the live item.
import { statSync } from 'node:fs';
import { atomicWriteJson, existsSync, lf, now, path, readConfig, readFileSync, readJson } from './lib/common.mjs';
import { sha256 } from './lib/fsutil.mjs';
import { DONE, itemDir } from './item.mjs';
import { FRESH_MIN, mirrorDir, mirrorOf } from './machines.mjs';
import { overview } from './gates.mjs';
import { answer } from './ship.mjs';

const SHAPE = 2;       // raise it when what a view says changes, so finished items are written again too
const REWRITE_MIN = 5; // an open item's view is written again this often when nothing changed, so its age means something
const attempt = (fn) => { try { return fn(); } catch (err) { return { error: err.message }; } };
const soft = (f) => { try { return readJson(f, null); } catch { return null; } };
const age = (iso) => Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));

/** On the item's own machine, after each mirror. */
export function writeView(home, item) {
  const cfg = readConfig(home); if (!cfg.share) return null;
  const file = path.join(mirrorDir(cfg, item.id, cfg.machine, item.epoch), 'view.json'); const old = soft(file); const open = !DONE.includes(item.state);
  const basis = `${SHAPE} ` + ['item.json', 'gates.jsonl', 'actions.jsonl'].map((f) => path.join(itemDir(home, item.id), f)).map((f) => (existsSync(f) ? `${statSync(f).size}.${statSync(f).mtimeMs}` : '-')).join(' ');
  if (!open && old?.basis === basis) return null;
  const v = { item: item.id, state: item.state, basis, gates: attempt(() => overview(home, item.id)), ship: attempt(() => answer(home, item.id)) };
  if (old && open && age(old.at) < REWRITE_MIN && JSON.stringify({ ...old, at: undefined }) === JSON.stringify(v)) return null;
  atomicWriteJson(file, { ...v, at: now() });
  return file;
}

/** An item another machine has, as it last wrote it, or null when this machine has it. */
export function remoteView(home, id) {
  const m = mirrorOf(home, id); if (!m) return null;
  const v = m.dir ? soft(path.join(m.dir, 'view.json')) : null; const spec = m.dir && path.join(m.dir, 'spec.md'); const hasSpec = !!spec && existsSync(spec);
  const state = (m.item ?? v)?.state ?? null; const old = v ? age(v.at) : null; const stale = old !== null && old > FRESH_MIN && !DONE.includes(state);
  const shown = v?.gates?.spec?.subject; const notes = [];
  if (!v) notes.push(`${m.machine} hasn't written what it knows about ${id} yet`);
  if (stale) notes.push(`STALE: ${m.machine} last wrote this ${old} minutes ago, so it may be different by now`);
  if (shown && hasSpec && shown !== `spec:${sha256(lf(readFileSync(spec, 'utf8')))}` && attempt(() => v.gates.spec.passed) === true) notes.push('the spec and its gate don\'t match yet: still syncing, look again shortly');
  const mirror = { machine: m.machine, state, spec: hasSpec ? spec : null, written: v?.at ?? null, minutes_old: old, stale, ...(notes.length ? { note: notes.join('; ') } : {}) };
  return { mirror, gates: v?.gates ?? null, ship: v?.ship ?? null };
}
