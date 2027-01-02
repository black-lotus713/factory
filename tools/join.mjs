#!/usr/bin/env node
// Join this machine to a factory. The primary puts this file at the top of the synced folder; on the new machine:
//   node <synced folder>/join.mjs --name <machine> [--dir C:\factory] [--home C:\factory-home]
// It checks that the published factory has synced completely, installs it, and writes this machine's config. It stands
// alone on purpose: nothing of the factory is here yet.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const flag = (k) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : undefined; };
const win = process.platform === 'win32';
const share = path.resolve(flag('share') || path.dirname(fileURLToPath(import.meta.url)));
const dir = path.resolve(flag('dir') || (win ? 'C:\\factory' : path.join(process.env.HOME, 'factory')));
const home = path.resolve(flag('home') || process.env.FACTORY_HOME || (win ? 'C:\\factory-home' : path.join(process.env.HOME, 'factory-home')));
const name = flag('name');
const stop = (m) => { console.error(`join: ${m}`); process.exit(1); };
const json = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };

if (!name || !/^[A-Za-z0-9][\w-]*$/.test(name)) stop('give this machine a name: --name laptop');
const cur = json(path.join(share, 'factory', 'current.json'));
if (!cur) stop(`${share} has no published factory (or it hasn't synced yet)`);
if (existsSync(path.join(share, 'machines', `${name}.json`))) stop(`a machine called ${name} already joined: pick another name`);
const config = path.join(home, 'machine', 'config.json');
if (json(config)?.share) stop(`${home} already belongs to a factory`);
if (existsSync(dir)) stop(`${dir} already exists: pass --dir for another folder`);
const src = path.join(share, 'factory', cur.version);
const m = json(path.join(src, 'manifest.json'));
// Check the installer itself before running any of it; it then checks the rest.
for (const f of ['tools/machines.mjs', 'tools/item.mjs', 'tools/setup.mjs', 'tools/lib/common.mjs', 'tools/lib/fsutil.mjs', 'tools/lib/lock.mjs']) {
  const p = path.join(src, ...f.split('/'));
  if (!m?.files?.[f] || !existsSync(p) || createHash('sha256').update(readFileSync(p)).digest('hex') !== m.files[f]) stop(`factory ${cur.version} hasn't finished syncing (${f}): try again shortly`);
}
const primary = cur.by;
const { installFrom } = await import(pathToFileURL(path.join(src, 'tools', 'machines.mjs')).href);
try { installFrom(share, cur.version, dir); } catch (err) { stop(err.message); }
mkdirSync(path.dirname(config), { recursive: true });
writeFileSync(config, `${JSON.stringify({ machine: name, share, primary, repos: {} }, null, 2)}\n`);
const t = (x) => `node "${path.join(dir, 'tools', x)}"`;
console.log(`${name} joined ${primary}'s factory (version ${cur.version}). Next, on this machine:
  1. ${t('install.mjs')} --user-guard --home "${home}"
  2. ${t('install.mjs')} --user-heartbeat --home "${home}"
  3. open claude once in ${home} and accept the trust prompt
  4. ${t('machines.mjs')} repo <name> <folder> --home "${home}"
     for each repo it should work on
  5. open claude once in each of those repo folders too, and accept the trust prompt: a trusted parent folder isn't enough
  6. ${t('autostart.mjs')} install --home "${home}"
     keeps the factory's loop running from now on, through restarts
  7. ${t('machines.mjs')} check --home "${home}"
     says what is still missing, and how to fix it. Run it until everything passes`);
