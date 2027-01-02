#!/usr/bin/env node
// Several machines, no server: they meet in a synced folder (OneDrive, Dropbox, a file share), set by the owner (D82).
// Every file in it has exactly one writer, so a sync conflict can't lose anything:
//
//   factory/<version>/..., factory/current.json      the primary publishes factory versions
//   machines/<machine>.json                          that machine's heartbeat
//   assignments/<item>.json                          the primary: who has the item, and its epoch
//   items/<item>/<machine>.e<epoch>/...              the machine that has it: a mirror of its records
//   mail/<from>/<to>/<time>-<n>.json                 the sender; written once, never changed
//
// One machine is the primary. The attended orchestrator runs there and is the only one who hands out work, so two
// machines never compete for an item. Moving an item raises its epoch. The machine that lost it is stopped twice:
//   1. its scripts refuse to act unless the assignment still names it and it has heard from the primary lately;
//   2. the new branches carry the new epoch, and any newer epoch on the git remote stops it even if its synced folder
//      is stale or offline.
import { copyFileSync, mkdirSync, readdirSync, rmSync, statSync, renameSync } from 'node:fs';
import {
  assertName, atomicWriteJson, cli, codedError, existsSync, factoryDir, git, homeDir, isPrimary, now, parseArgs, path, print, readConfig,
  readJson, repoTrusted, sha, str, trustSteps, writeConfig,
} from './lib/common.mjs';
import { sha256File } from './lib/fsutil.mjs';
import { branchFor, DONE, itemDir, itemFile, listItems, loadItem } from './item.mjs';

export const FRESH_MIN = 15;  // a helper acts only if it heard from the primary within this
export const DEAD_MIN = 30;   // a machine silent for longer may have its items moved
export const SOON_MIN = 5;    // silent for longer than this is worth saying when something waits for it
const minutes = (iso, at = Date.now()) => (at - Date.parse(iso)) / 60000;

export function shareOf(cfg) {
  if (!cfg.share) throw codedError('NO_SHARE', 'this factory runs on one machine: machines.mjs share <synced folder> sets one up');
  if (!existsSync(cfg.share)) throw codedError('SHARE_GONE', `${cfg.share} isn't there: is the sync app running?`);
  return cfg.share;
}
const S = (cfg, ...p) => path.join(shareOf(cfg), ...p);
/** A half-synced file reads as missing, never as wrong. */
const soft = (f, d = null) => { try { return readJson(f, d); } catch { return d; } };

// ---------- the shared folder ----------

export function share(home, dir, machine) {
  assertName(machine, 'machine');
  const abs = path.resolve(dir);
  if (!existsSync(abs)) throw codedError('NO_FOLDER', `${abs} doesn't exist`);
  if (existsSync(path.join(abs, 'factory', 'current.json'))) throw codedError('IN_USE', `${abs} already belongs to a factory: join it instead`);
  const old = readConfig(home).machine;
  if (listItems(home).some((i) => !DONE.includes(i.state)) && machine !== old) throw codedError('ITEMS_OPEN', `finish open items first, or keep the machine name ${old}`);
  const cfg = writeConfig(home, { share: abs, machine, primary: machine });
  const pub = publish(home);
  beat(home);
  for (const it of listItems(home)) if (!DONE.includes(it.state)) assign(home, it);
  return { ...cfg, factory: pub.version };
}

const factoryFiles = (dir) => git(dir, ['ls-files', '-z']).split('\0').filter(Boolean);
/** Put this factory's committed code in the shared folder. The manifest goes last, so a half-copied version is never used. */
export function publish(home) {
  const cfg = readConfig(home); const share = shareOf(cfg);
  if (!isPrimary(cfg)) throw codedError('NOT_PRIMARY', `only ${cfg.primary} publishes`);
  const src = factoryDir();
  if (git(src, ['status', '--porcelain'])) throw codedError('DIRTY', 'commit the factory\'s changes before publishing them');
  const version = git(src, ['rev-parse', '--short=12', 'HEAD']);
  const dst = path.join(share, 'factory', version);
  const files = {};
  for (const f of factoryFiles(src)) {
    const out = path.join(dst, ...f.split('/')); mkdirSync(path.dirname(out), { recursive: true });
    copyFileSync(path.join(src, ...f.split('/')), out); files[f] = sha256File(out);
  }
  atomicWriteJson(path.join(dst, 'manifest.json'), { version, at: now(), files });
  copyFileSync(path.join(src, 'tools', 'join.mjs'), path.join(share, 'join.mjs'));
  atomicWriteJson(path.join(share, 'factory', 'current.json'), { version, at: now(), by: cfg.machine });
  return { version, files: Object.keys(files).length };
}

/** Bring this machine to the published version, once every file has synced and matches. */
export function update(home, { dir = factoryDir() } = {}) {
  const cfg = readConfig(home); const share = shareOf(cfg);
  if (isPrimary(cfg)) return { updated: false, why: 'the primary runs its own checkout' };
  const cur = soft(path.join(share, 'factory', 'current.json'));
  if (!cur) throw codedError('NOT_SYNCED', 'no published factory has synced here yet');
  if (soft(path.join(dir, 'manifest.json'))?.version === cur.version) return { updated: false, version: cur.version };
  if (listItems(home).some((i) => !DONE.includes(i.state) && i.machine === cfg.machine)) return { updated: false, version: cur.version, why: 'waiting: this machine has open items, and their sessions run from the current version' };
  return installFrom(share, cur.version, dir);
}
export function installFrom(share, version, dir) {
  if (existsSync(path.join(dir, '.git'))) throw codedError('IS_A_CHECKOUT', `${dir} is a git checkout: update it with git`);
  const src = path.join(share, 'factory', assertName(version, 'version'));
  const m = soft(path.join(src, 'manifest.json'));
  if (!m?.files) throw codedError('NOT_SYNCED', `factory ${version} hasn't finished syncing`);
  for (const [f, h] of Object.entries(m.files)) {
    const p = path.join(src, ...f.split('/'));
    if (f.split('/').includes('..') || path.isAbsolute(f)) throw codedError('BAD_MANIFEST', `bad path ${f}`);
    if (!existsSync(p) || sha256File(p) !== h) throw codedError('NOT_SYNCED', `factory ${version} hasn't finished syncing (${f})`);
  }
  const next = `${dir}.next`; rmSync(next, { recursive: true, force: true });
  for (const f of [...Object.keys(m.files), 'manifest.json']) {
    const out = path.join(next, ...f.split('/')); mkdirSync(path.dirname(out), { recursive: true }); copyFileSync(path.join(src, ...f.split('/')), out);
  }
  const old = `${dir}.old`; rmSync(old, { recursive: true, force: true });
  if (existsSync(dir)) renameSync(dir, old);
  renameSync(next, dir);
  return { updated: true, version, dir };
}

// ---------- heartbeats ----------

export function beat(home, extra = {}) {
  const cfg = readConfig(home);
  if (!cfg.share) return null;
  const rec = { machine: cfg.machine, at: now(), primary: isPrimary(cfg), factory: soft(path.join(factoryDir(), 'manifest.json'))?.version ?? null,
    items: listItems(home).filter((i) => i.machine === cfg.machine && !DONE.includes(i.state)).map((i) => i.id),
    untrusted: Object.entries(cfg.repos).filter(([, d]) => repoTrusted(d) === false).map(([repo, dir]) => ({ repo, dir })),
    troubles: Object.values(soft(path.join(homeDir(home), 'machine', 'troubles.json'), {})).map(({ item, step, kind, text, since }) => ({ item, step, kind, text, since })), ...extra };
  atomicWriteJson(S(cfg, 'machines', `${cfg.machine}.json`), rec);
  return rec;
}
export function machines(home) {
  const cfg = readConfig(home);
  if (!cfg.share) return [{ machine: cfg.machine, at: now(), primary: true, silent_minutes: 0, items: listItems(home).filter((i) => !DONE.includes(i.state)).map((i) => i.id) }];
  const d = S(cfg, 'machines');
  return (existsSync(d) ? readdirSync(d) : []).filter((f) => /^[A-Za-z0-9][\w.-]*\.json$/.test(f)).map((f) => soft(path.join(d, f)))
    .filter((m, i, a) => m?.machine && a.findIndex((x) => x?.machine === m.machine) === i).map((m) => ({ ...m, silent_minutes: Math.round(minutes(m.at)) }));
}

// ---------- assignments ----------

const assignmentFile = (cfg, id) => S(cfg, 'assignments', `${assertName(id, 'item')}.json`);
export const mirrorDir = (cfg, id, machine, epoch) => S(cfg, 'items', id, `${machine}.e${epoch}`);

/** Which machine has the item now: its assignment, since this machine's own copy may be older. */
export function machineOf(home, id) {
  const cfg = readConfig(home);
  return (cfg.share ? soft(path.join(cfg.share, 'assignments', `${assertName(id, 'item')}.json`))?.machine : null) ?? loadItem(home, id).machine;
}
/** Where another machine's records of its item are: { machine, dir, item }, with dir and item null until they synced. Null when this machine has it. */
export function mirrorOf(home, id) {
  const cfg = readConfig(home); if (!cfg.share) return null;
  const a = soft(path.join(cfg.share, 'assignments', `${assertName(id, 'item')}.json`));
  if (!a || a.machine === cfg.machine) return null;
  const dir = path.join(cfg.share, 'items', id, `${a.machine}.e${a.epoch}`); const item = soft(path.join(dir, 'item.json'));
  return { machine: a.machine, dir: item ? dir : null, item };
}

/** Hand an item to its machine (the primary only). With no shared folder there is nothing to hand over. */
export function assign(home, item, extra = {}) {
  const cfg = readConfig(home);
  if (!cfg.share) {
    if (item.machine !== cfg.machine) throw codedError('NO_SHARE', `this factory has one machine, ${cfg.machine}`);
    return null;
  }
  if (!isPrimary(cfg)) throw codedError('NOT_PRIMARY', `only the orchestrator on ${cfg.primary} hands out items`);
  const from = extra.from || mirror(home, item, { machine: cfg.machine });
  const rec = { item: item.id, machine: item.machine, epoch: item.epoch, at: now(), from };
  atomicWriteJson(assignmentFile(cfg, item.id), rec);
  return rec;
}

/** May this machine act on the item right now? Throws FENCED or CANT_CONFIRM. Asks the git remote as well. */
export function assertOwns(home, item) {
  const cfg = readConfig(home);
  if (item.machine !== cfg.machine) throw codedError('FENCED', `${item.id} belongs to ${item.machine}, not ${cfg.machine}`);
  if (!cfg.share) return true;
  const a = soft(assignmentFile(cfg, item.id));
  if (!a) throw codedError('CANT_CONFIRM', `no assignment for ${item.id} has synced here`);
  if (a.machine !== cfg.machine || a.epoch !== item.epoch) throw codedError('FENCED', `${item.id} moved to ${a.machine} (epoch ${a.epoch}): this machine stops working on it`);
  if (!isPrimary(cfg)) {
    const p = soft(S(cfg, 'machines', `${cfg.primary}.json`));
    if (!p || minutes(p.at) > FRESH_MIN) throw codedError('CANT_CONFIRM', `nothing heard from ${cfg.primary} for ${p ? Math.round(minutes(p.at)) : '?'} minutes, so ${item.id} may have moved: try again once syncing works`);
  }
  for (const r of item.repos) {
    const newer = git(r.dir, ['ls-remote', '--heads', r.remote, `refs/heads/item/${item.id}-e*`]).split('\n').map((l) => Number(/-e(\d+)\//.exec(l)?.[1])).filter((n) => n > item.epoch);
    if (newer.length) throw codedError('FENCED', `${item.id} has epoch ${Math.max(...newer)} branches on ${r.name}: another machine took it over`);
  }
  return true;
}

const LIGHT = /^(item\.json|README\.md|spec\.md|plan\.md|gates\.jsonl|actions\.jsonl|decisions\.jsonl|(status|sessions|briefs|inbox)\/[^/]+)$/;
function lightFiles(dir) {
  const top = readdirSync(dir, { withFileTypes: true });
  return top.flatMap((e) => (e.isDirectory() ? (['status', 'sessions', 'briefs', 'inbox'].includes(e.name) ? readdirSync(path.join(dir, e.name)).map((f) => `${e.name}/${f}`) : []) : [e.name]))
    .filter((f) => LIGHT.test(f) && !/\.(lock|tmp|break)$/.test(f));
}
/** Copy an item's records to the shared folder (changed files only). Returns the mirror's name. */
export function mirror(home, item, { machine } = {}) {
  const cfg = readConfig(home);
  if (!cfg.share) return null;
  const who = machine || cfg.machine; const dst = mirrorDir(cfg, item.id, who, item.epoch); const src = itemDir(home, item.id);
  for (const f of lightFiles(src)) {
    const a = path.join(src, ...f.split('/')); const b = path.join(dst, ...f.split('/'));
    if (existsSync(b) && statSync(b).size === statSync(a).size && sha256File(a) === sha256File(b)) continue;
    mkdirSync(path.dirname(b), { recursive: true }); const t = `${b}.${process.pid}.tmp`; copyFileSync(a, t); renameSync(t, b);
  }
  return `${who}.e${item.epoch}`;
}

/**
 * Move an item to another machine (the primary only, on the owner's word). Refused while its machine is still heard
 * from, unless that machine is told to let go (--release) and is not the one that died.
 */
export function move(home, id, to, { release = false } = {}) {
  const cfg = readConfig(home);
  if (!isPrimary(cfg)) throw codedError('NOT_PRIMARY', `only the orchestrator on ${cfg.primary} moves items`);
  const a = soft(assignmentFile(cfg, id));
  if (!a) throw codedError('NO_ITEM', `no assignment for ${id}`);
  const all = machines(home); const old = all.find((m) => m.machine === a.machine); const next = all.find((m) => m.machine === to);
  if (a.machine === to) throw codedError('SAME_MACHINE', `${id} is already on ${to}`);
  if (!next || next.silent_minutes > FRESH_MIN) throw codedError('TARGET_SILENT', `${to} hasn't been heard from lately`);
  if (old && old.silent_minutes <= DEAD_MIN && !release) throw codedError('STILL_ALIVE', `${a.machine} was heard from ${old.silent_minutes} minutes ago: pass --release to take ${id} from a working machine`);
  if (a.machine === cfg.machine) mirror(home, loadItem(home, id));
  const from = `${a.machine}.e${a.epoch}`;
  const rec = { item: id, machine: to, epoch: a.epoch + 1, at: now(), from: existsSync(S(cfg, 'items', id, from, 'item.json')) ? from : a.from, moved_from: a.machine };
  atomicWriteJson(assignmentFile(cfg, id), rec);
  if (to === cfg.machine) takeAssigned(home);
  const uses = (soft(S(cfg, 'items', id, rec.from, 'item.json'))?.repos || []).map((r) => r.name);
  const closed = (next.untrusted || []).filter((u) => uses.includes(u.repo));
  return { ...rec, ...(closed.length ? { warning: `it can't start yet: on ${to}, ${closed.map((u) => trustSteps(u.dir)).join('; ')}` } : {}), note: `work pushed from ${a.machine} carries over; anything that machine never pushed stays only there` };
}

/** Take the items assigned here that this machine doesn't have yet, and let go of those that moved away. */
export function takeAssigned(home) {
  const cfg = readConfig(home);
  if (!cfg.share) return { taken: [], lost: [], waiting: [] };
  const d = S(cfg, 'assignments'); const out = { taken: [], lost: [], waiting: [] };
  for (const f of existsSync(d) ? readdirSync(d).filter((x) => x.endsWith('.json')) : []) {
    const a = soft(path.join(d, f));
    if (!a?.item || f !== `${a.item}.json`) continue;
    const here = existsSync(itemFile(home, a.item)) ? loadItem(home, a.item) : null;
    if (a.machine !== cfg.machine) {
      if (here && here.machine === cfg.machine && here.epoch < a.epoch) { atomicWriteJson(itemFile(home, a.item), { ...here, machine: a.machine }); out.lost.push(a.item); }
      continue;
    }
    if (here && here.epoch === a.epoch && here.machine === cfg.machine) continue;
    try { importItem(home, cfg, a, here); out.taken.push(a.item); } catch (err) { out.waiting.push({ item: a.item, why: err.message }); }
  }
  return out;
}

function importItem(home, cfg, a, here) {
  const src = S(cfg, 'items', a.item, a.from);
  const it = soft(path.join(src, 'item.json'));
  if (!it) throw codedError('NOT_SYNCED', `${a.item}'s records haven't synced yet`);
  const repos = it.repos.map((r) => {
    const dir = cfg.repos[r.name];
    if (!dir) throw codedError('UNKNOWN_REPO', `repo ${r.name} isn't registered on ${cfg.machine}: machines.mjs repo ${r.name} <folder>`);
    git(dir, ['fetch', '-q', r.remote]);
    return { ...r, dir };
  });
  const next = { ...it, repos, machine: cfg.machine, epoch: a.epoch, taken: now() };
  const was = { ...it, epoch: a.epoch - 1 };
  if (a.epoch > 1) {
    // Claim the new epoch on the git remote first: from here on the old machine can't act, synced or not.
    for (const r of repos) {
      const old = sha(r.dir, `refs/remotes/${r.remote}/${branchFor(was)}`);
      const start = old || r.base; const branch = branchFor(next);
      if (!sha(r.dir, `refs/heads/${branch}`)) git(r.dir, ['branch', '--no-track', branch, start]);
      git(r.dir, ['push', '-q', r.remote, `refs/heads/${branch}:refs/heads/${branch}`]);
    }
  }
  const dst = itemDir(home, a.item);
  if (here) renameSync(dst, `${dst}.before-e${a.epoch}-${Date.now()}`);
  for (const d of ['briefs', 'sessions', 'status', 'inbox', 'trees', 'scratch']) mkdirSync(path.join(dst, d), { recursive: true });
  // The old machine's sessions can't be resumed here: keep their records as history, not as sessions.
  for (const f of lightFiles(src).filter((x) => x !== 'item.json')) {
    const out = path.join(dst, ...(f.includes('/') && a.epoch > 1 ? ['history', a.from, ...f.split('/')] : f.split('/')));
    mkdirSync(path.dirname(out), { recursive: true }); copyFileSync(path.join(src, ...f.split('/')), out);
  }
  atomicWriteJson(itemFile(home, a.item), next);
}

// ---------- mail ----------

let n = 0;
/** Mail to another machine: one new file, written once. */
export function sendMail(home, to, body) {
  const cfg = readConfig(home);
  assertName(to, 'machine');
  const name = `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}-${n++}.json`;
  atomicWriteJson(S(cfg, 'mail', cfg.machine, to, name), { from: cfg.machine, to, at: now(), ...body });
  return { mailed: to, ...body };
}
const MAIL_RE = /^\d{4}-[\dTZ-]+-\d+-\d+\.json$/;
/** Mail from here that a machine hasn't been heard from since. */
export function undelivered(home, to) {
  const cfg = readConfig(home); if (!cfg.share) return [];
  const heard = (soft(S(cfg, 'machines', `${to}.json`))?.at ?? '').replace(/[:.]/g, '-'); const box = S(cfg, 'mail', cfg.machine, to);
  return (existsSync(box) ? readdirSync(box) : []).filter((f) => MAIL_RE.test(f) && f > heard).sort().map((f) => ({ file: f, ...soft(path.join(box, f), {}) }))
    .map((m) => ({ ...m, what: m.type === 'owner-ok' ? `your yes (${m.what}) for ${m.item}` : m.type === 'steer' ? `${m.do} ${m.name ?? m.item}` : m.type ?? 'mail' }));
}
/** When a machine will act on what was just sent to it. */
export function reach(home, to) {
  const m = machines(home).find((x) => x.machine === to);
  return m && m.silent_minutes <= SOON_MIN ? `${to} acts on its next round; news says how it went` : `waiting: ${to} was last heard from ${m ? `${m.silent_minutes} minutes ago` : 'never'}, and acts when it is back`;
}
const readMailFile = (home) => path.join(homeDir(home), 'machine', 'mail-read.json');
/** Handle every new letter once. `handle(letter)` throwing leaves it for the next round. */
export async function takeMail(home, handle) {
  const cfg = readConfig(home); const done = []; const failed = [];
  if (!cfg.share) return { done, failed };
  const seen = new Set(soft(readMailFile(home), [])); const root = S(cfg, 'mail');
  for (const from of existsSync(root) ? readdirSync(root).filter((x) => x !== cfg.machine) : []) {
    const box = path.join(root, from, cfg.machine);
    for (const f of (existsSync(box) ? readdirSync(box) : []).filter((x) => MAIL_RE.test(x)).sort()) {
      const key = `${from}/${f}`; if (seen.has(key)) continue;
      const m = soft(path.join(box, f)); if (!m || m.from !== from) continue;
      try { await handle(m); seen.add(key); atomicWriteJson(readMailFile(home), [...seen].slice(-5000)); done.push(m); } catch (err) { failed.push({ mail: key, letter: m, why: err.message, code: err.code }); }
    }
  }
  return { done, failed };
}

cli(import.meta.url, 'machines', async (argv) => {
  const { pos: [cmd, a, b], flags } = parseArgs(argv); const home = str(flags.home);
  if (cmd === 'share') { print(share(home, a, str(flags.name))); return 0; }
  if (cmd === 'publish') { print(publish(home)); return 0; }
  if (cmd === 'update') { print(update(home)); return 0; }
  if (cmd === 'move') { print(move(home, a, str(flags.to), { release: flags.release === true })); return 0; }
  if (cmd === 'repo') { const { registered } = await import('./item.mjs'); print(registered(home, a, b)); return 0; }
  if (cmd === 'check') { const { checkMachine, report } = await import('./check.mjs'); return report(await checkMachine(home)); }
  if (cmd === 'list') { for (const m of machines(home)) print(`${m.machine}${m.primary ? ' (primary)' : ''}  heard from ${m.silent_minutes} min ago  items: ${(m.items || []).join(', ') || 'none'}`); return 0; }
  console.error('usage: machines.mjs share <synced folder> --name <this machine>   first machine: becomes the primary\n       machines.mjs publish | update | list | repo <name> <folder>\n       machines.mjs check   can this machine do the work? what is missing, and how to fix it\n       machines.mjs move <item> --to <machine> [--release]   [--home H]\nA new machine joins with: node <synced folder>/join.mjs --name <machine>');
  return 2;
});
