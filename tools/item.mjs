#!/usr/bin/env node
// Work items. An item belongs to no repo: it is a folder <FACTORY_HOME>/items/<item>/ whose item.json lists every
// repo it changes, in build order (D76). It is laid out like an effort folder (status, inbox, sessions), so
// status.mjs and inbox.mjs work on it unchanged.
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import {
  appendLine, assertName, atomicWriteJson, cli, codedError, existsSync, git, homeDir, isAncestor, list, now, parseArgs, path, print,
  readConfig, readJson, readJsonl, repoTrusted, sha, str, trustSteps, tryGit, writeConfig,
} from './lib/common.mjs';
import { withLock } from './lib/lock.mjs';
import { loadSetup } from './setup.mjs';

export const STATES = Object.freeze(['spec', 'building', 'review', 'shipping', 'shipped', 'closed', 'cancelled']);
export const DONE = Object.freeze(['shipped', 'closed', 'cancelled']);
/** Ended without shipping, on the owner's word: nothing starts, wakes, or merges it any more. */
export const isClosed = (item) => ['closed', 'cancelled'].includes(item.state);
export const itemsDir = (home) => path.join(homeDir(home), 'items');
export const itemDir = (home, id) => path.join(itemsDir(home), assertName(id, 'item'));
export const itemFile = (home, id) => path.join(itemDir(home, id), 'item.json');

export function loadItem(home, id) {
  const it = readJson(itemFile(home, id), null);
  if (!it) throw codedError('NO_ITEM', `no item ${id} in ${itemsDir(home)}`);
  return it;
}
/** Every item, without the copies set aside when a moved item came back to a machine that once had it. */
export function listItems(home) {
  if (!existsSync(itemsDir(home))) return [];
  return readdirSync(itemsDir(home)).filter((d) => !/\.before-e\d+-\d+$/.test(d) && existsSync(path.join(itemsDir(home), d, 'item.json'))).map((d) => loadItem(home, d));
}
export async function updateItem(home, id, fn) {
  return withLock(`${itemFile(home, id)}.lock`, async () => {
    const it = loadItem(home, id);
    const next = (await fn(it)) || it;
    next.updated = now();
    atomicWriteJson(itemFile(home, id), next);
    return next;
  });
}
export const repoOf = (item, name) => {
  const r = item.repos.find((x) => x.name === name);
  if (!r) throw codedError('NOT_IN_ITEM', `${name} is not a repo of ${item.id} (${item.repos.map((x) => x.name).join(', ')})`);
  return r;
};

/**
 * Branch names carry the epoch: item/<id>/work, then item/<id>-e2/work once the item moved to another machine. A
 * machine that lost the item can therefore never reach the branch that replaced its own (D82).
 */
export const branchFor = (item, task = 'work') => `item/${item.id}${item.epoch > 1 ? `-e${item.epoch}` : ''}/${assertName(task, 'task')}`;

export function registerRepo(home, name, dir) {
  assertName(name, 'repo');
  const top = git(path.resolve(dir), ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const main = path.dirname(top);
  const cfg = readConfig(home);
  writeConfig(home, { repos: { ...cfg.repos, [name]: main } });
  return { name, dir: main };
}

/** The same, and what the owner still has to do before sessions can use it. */
export function registered(home, name, dir) {
  const r = registerRepo(home, name, dir);
  return repoTrusted(r.dir) === false ? { ...r, next: trustSteps(r.dir) } : r;
}

/** Create an item. `repos` are registered names in build order: what others depend on first. */
export async function createItem(home, id, { title, kind = 'feature', repos = [], source = null, text = '', machine } = {}) {
  assertName(id, 'item');
  if (/-e\d+$/i.test(id)) throw codedError('BAD_NAME', `${id}: an item name can't end in -e<number> (that marks a moved item's branches)`);
  if (!title) throw codedError('BAD_ITEM', 'an item needs a title');
  if (!['feature', 'bug'].includes(kind)) throw codedError('BAD_ITEM', 'kind is feature or bug');
  if (!repos.length || new Set(repos).size !== repos.length) throw codedError('BAD_ITEM', 'name at least one repo, each once');
  if (existsSync(itemFile(home, id))) throw codedError('EXISTS', `item ${id} already exists`);
  const cfg = readConfig(home);
  const rs = repos.map((name) => {
    const dir = cfg.repos[name];
    if (!dir) throw codedError('UNKNOWN_REPO', `repo ${name} isn't registered on this machine: item.mjs repo ${name} <folder>`);
    tryGit(dir, ['fetch', '-q', 'origin']);
    const { setup } = loadSetup(dir);
    const target = setup.shipping.merge.target;
    const base = sha(dir, `refs/remotes/origin/${target}`) || sha(dir, `refs/heads/${target}`);
    if (!base) throw codedError('NO_TARGET', `${name} has no branch ${target}, which its setup merges into`);
    return { name, dir, remote: 'origin', target, base };
  });
  const dir = itemDir(home, id);
  for (const d of ['briefs', 'sessions', 'status', 'inbox', 'trees', 'scratch']) mkdirSync(path.join(dir, d), { recursive: true });
  const item = { schema: 1, id, title, kind, source, state: 'spec', epoch: 1, machine: machine || cfg.machine, repos: rs, created: now(), updated: now() };
  writeFileSync(path.join(dir, 'README.md'), `# ${title}\n\nItem ${id} (${kind}${source ? `, ${source}` : ''}). Repos, in build order: ${repos.join(', ')}.\n\n${text || '(the request goes here)'}\n`);
  atomicWriteJson(itemFile(home, id), item);
  return item;
}

export async function setState(home, id, state) {
  if (!STATES.includes(state)) throw codedError('BAD_STATE', `state is one of ${STATES.join(', ')}`);
  return updateItem(home, id, (it) => ({ ...it, state }));
}

/** The commit each repo's work branch is at here, or null where there is none yet. */
export const heads = (item) => Object.fromEntries(item.repos.map((r) => [r.name, sha(r.dir, `refs/heads/${branchFor(item)}`)]));
/** What a gate judged: "api@<sha>,ui@<sha>". Any new commit is a new subject. Refuses until every repo has work. */
export function subjectOf(item) {
  const h = heads(item);
  const missing = Object.keys(h).filter((k) => !h[k]);
  if (missing.length) throw codedError('NO_WORK', `${item.id} has no ${branchFor(item)} branch yet in ${missing.join(', ')}`);
  return Object.entries(h).map(([k, v]) => `${k}@${v}`).join(',');
}
export function baseOf(r, head) {
  const t = sha(r.dir, `refs/remotes/${r.remote}/${r.target}`) || sha(r.dir, `refs/heads/${r.target}`);
  // Once merged, the merge base is the head itself; the recorded base still shows what the item changed.
  return isAncestor(r.dir, head, t) ? r.base : git(r.dir, ['merge-base', t, head]);
}

export const sessionsFile = (home, id, name) => path.join(itemDir(home, id), 'sessions', `${assertName(name, 'session')}.json`);
export const loadSession = (home, id, name) => readJson(sessionsFile(home, id, name), null);
export function sessionsOf(home, id) {
  const d = path.join(itemDir(home, id), 'sessions');
  return existsSync(d) ? readdirSync(d).filter((f) => f.endsWith('.json')).map((f) => readJson(path.join(d, f))) : [];
}
export const logAction = (home, id, entry) => appendLine(path.join(itemDir(home, id), 'actions.jsonl'), { at: now(), ...entry });
export const actionsOf = (home, id) => readJsonl(path.join(itemDir(home, id), 'actions.jsonl'));

cli(import.meta.url, 'item', async (argv) => {
  const { pos: [cmd, a, b], flags } = parseArgs(argv);
  const home = str(flags.home);
  if (cmd === 'repo') { print(registered(home, a, b)); return 0; }
  if (cmd === 'create') {
    const machine = str(flags.machine);
    const it = await createItem(home, a, { title: str(flags.title), kind: str(flags.kind), repos: list(flags.repos), source: str(flags.source), text: str(flags.text), machine });
    const { assign } = await import('./machines.mjs');
    assign(home, it);
    print(it); return 0;
  }
  if (cmd === 'show') { const it = loadItem(home, a); print({ ...it, heads: heads(it), sessions: sessionsOf(home, a) }); return 0; }
  if (cmd === 'list') { const { mirrorOf } = await import('./machines.mjs'); for (const own of listItems(home)) { const m = mirrorOf(home, own.id); const it = { ...own, ...(m ? { state: m.item?.state ?? own.state, machine: m.machine } : {}) }; print(`${it.id}  ${it.state}  [${it.repos.map((r) => r.name).join(', ')}]  on ${it.machine}  ${it.title}`); } return 0; }
  if (cmd === 'state') {
    const it = loadItem(home, a); const { machine } = readConfig(home);
    if (it.machine !== machine) throw codedError('OTHER_MACHINE', `${a} is on ${it.machine}, which wouldn't hear of it: remote.mjs close ${a} --words "<the owner's>" ends it there`);
    print(await setState(home, a, b)); return 0;
  }
  console.error('usage: item.mjs repo <name> <folder>\n       item.mjs create <item> --title T --repos api,ui [--kind bug] [--source ID] [--text T] [--machine M]\n       item.mjs show <item> | list | state <item> <state>   [--home H]');
  return 2;
});
