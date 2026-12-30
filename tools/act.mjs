#!/usr/bin/env node
// The narrow door for every risky step (D80). Sessions can't push, open or merge PRs, queue builds, or release
// themselves (the guard blocks it); they ask this script, which makes its own checks first and logs what it did in
// items/<item>/actions.jsonl. Everything platform-specific goes through the repo's adapter.
import {
  changedFiles, cli, codedError, git, globMatch, homeDir, isAncestor, lf, parseArgs, print, readFileSync, remoteSha, shell, str, tryGit,
} from './lib/common.mjs';
import { actionsOf, baseOf, branchFor, heads, isClosed, loadItem, loadSession, logAction, repoOf, setState } from './item.mjs';
import { loadAdapter, loadSetup } from './setup.mjs';
import { mayBuild, ownerApproved } from './gates.mjs';
import { decide } from './ship.mjs';
import { findApproval, useApproval } from './approvals.mjs';
import { dropTree, scratchTree } from './preview.mjs';
import { withSlot } from './slot.mjs';
import { assertOwns } from './machines.mjs';

const prOf = (home, id, repo) => actionsOf(home, id).filter((a) => a.action === 'pr-open' && a.repo === repo).at(-1) || null;

function assertOpen(item) { if (isClosed(item)) throw codedError('CLOSED', `${item.id} is ${item.state}: nothing of it ships any more`); }
/** Every action starts here: the item is this machine's to act on, and the repo is one of its repos. */
function begin(home, id, repo, { closedOk = false } = {}) {
  const item = loadItem(home, id);
  assertOwns(home, item);
  if (!closedOk) assertOpen(item);
  const r = repoOf(item, repo);
  return { item, r, setup: loadSetup(r.dir, { remote: r.remote }).setup };
}

/** Push a session's own branch. Never forced, never another branch, never a change to the rules. */
export async function push(home, id, { by, repo }) {
  // Of a closed item too: that is how work that exists only here is saved.
  const { item, r, setup } = begin(home, id, repo, { closedOk: true });
  const s = loadSession(home, id, by);
  if (!s || !['worker', 'integrator'].includes(s.role)) throw codedError('NOT_A_WORKER', `${by} doesn't build in this item, so it has nothing to push`);
  const build = mayBuild(home, id);
  if (!build.ok) throw codedError('NOT_YET', build.why);
  const dir = s.trees?.[repo];
  if (!dir) throw codedError('NOT_YOURS', `${by} has no copy of ${repo}`);
  const branch = branchFor(item, s.task);
  if (git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']) !== branch) throw codedError('WRONG_BRANCH', `${dir} isn't on ${branch}`);
  if (git(dir, ['status', '--porcelain'])) throw codedError('DIRTY', 'commit or remove what is uncommitted first');
  const head = git(dir, ['rev-parse', 'HEAD']);
  const touched = changedFiles(r.dir, baseOf(r, head), head).filter((f) => setup.protected.some((g) => globMatch(g, f)));
  if (touched.length) throw codedError('PROTECTED', `this branch changes files only the owner changes: ${touched.join(', ')}`);
  tryGit(r.dir, ['fetch', '-q', r.remote]);
  const there = remoteSha(r.dir, r.remote, branch);
  if (there === head) return { action: 'push', repo, branch, sha: head, already: true };
  if (there && !isAncestor(r.dir, there, head)) throw codedError('NOT_FORWARD', `${branch} on ${r.remote} has commits this copy doesn't: bring them in, never force`);
  git(dir, ['push', '-q', r.remote, `${head}:refs/heads/${branch}`]);
  logAction(home, id, { action: 'push', by, repo, branch, sha: head });
  return { action: 'push', repo, branch, sha: head };
}

/** A draft PR for the item's work branch. */
export async function prOpen(home, id, { by, repo, bodyFile }) {
  const { item, r } = begin(home, id, repo);
  const branch = branchFor(item);
  const had = prOf(home, id, repo);
  if (had?.branch === branch) return { ...had, already: true };
  if (remoteSha(r.dir, r.remote, branch) !== heads(item)[repo]) throw codedError('PUSH_FIRST', `${branch} isn't pushed as it is here`);
  const a = await loadAdapter(r.dir, { home });
  const pr = await a.openPr({ dir: r.dir, branch, target: r.target, title: item.title, body: bodyFile ? lf(readFileSync(bodyFile, 'utf8')) : `Item ${item.id}${item.source ? ` (${item.source})` : ''}`, draft: true });
  const rec = { action: 'pr-open', by, repo, branch, pr: String(pr.id), url: pr.url };
  logAction(home, id, rec);
  return rec;
}

function assertShippable(home, item, r) {
  const d = decide(home, item.id);
  if (d.action === 'worker') throw codedError('NOT_PROVEN', d.reasons.join('; '));
  const head = heads(item)[r.name];
  if (remoteSha(r.dir, r.remote, branchFor(item)) !== head) throw codedError('PUSH_FIRST', `what is on ${r.remote} isn't the commit the gates passed`);
  return { d, head };
}

/** Ask people to look: only once the gates passed on exactly what is pushed. */
export async function prReady(home, id, { by, repo }) {
  const { item, r } = begin(home, id, repo);
  const { head } = assertShippable(home, item, r);
  const pr = prOf(home, id, repo);
  if (!pr) throw codedError('NO_PR', `open ${repo}'s PR first`);
  await (await loadAdapter(r.dir, { home })).markReady({ dir: r.dir, pr: pr.pr });
  logAction(home, id, { action: 'pr-ready', by, repo, pr: pr.pr, sha: head });
  return { action: 'pr-ready', repo, pr: pr.pr };
}

export async function build(home, id, { by, repo, name }) {
  const { item, r } = begin(home, id, repo);
  const head = heads(item)[repo];
  if (!head || remoteSha(r.dir, r.remote, branchFor(item)) !== head) throw codedError('PUSH_FIRST', 'only a pushed commit can be built');
  if (actionsOf(home, id).some((a) => a.action === 'build' && a.repo === repo && a.sha === head && a.name === (name || null))) throw codedError('ALREADY_QUEUED', `this commit's ${name || 'default'} build was already queued: its result is in the PR watcher's news`);
  const b = await (await loadAdapter(r.dir, { home })).queueBuild({ dir: r.dir, branch: branchFor(item), name });
  logAction(home, id, { action: 'build', by, repo, name: name || null, sha: head, build: b?.id ?? null });
  return { action: 'build', repo, build: b?.id ?? null };
}

async function mergeDirect(home, item, r, setup, head) {
  const target = r.target;
  for (let n = 0; ; n++) {
    git(r.dir, ['fetch', '-q', r.remote]);
    const tip = remoteSha(r.dir, r.remote, target);
    if (isAncestor(r.dir, head, tip)) return tip;
    const dir = scratchTree(home, item, r, tip, 'merge');
    try {
      const m = tryGit(dir, ['-c', 'user.name=factory', '-c', 'user.email=factory@localhost', 'merge', '--no-ff', '-q', '-m', `Merge ${branchFor(item)}: ${item.title}`, head]);
      if (m.code !== 0) throw codedError('MERGE_CONFLICT', `${r.name}: ${git(dir, ['diff', '--name-only', '--diff-filter=U']).split('\n').join(', ') || m.err}`);
      // What ships is the merge, so the merge is what gets tested.
      for (const cmd of [setup.tests.prepare, setup.tests.full]) {
        const res = cmd ? await withSlot(homeDir(home), `${item.id}-merge`, () => shell(cmd, { cwd: dir })) : { code: 0 };
        if (res.code !== 0) throw codedError('MERGE_BROKE_TESTS', `${r.name}: ${cmd} fails once merged into ${target}: ${res.tail}`);
      }
      assertOwns(home, loadItem(home, item.id)); assertOpen(loadItem(home, item.id));
      const merged = git(dir, ['rev-parse', 'HEAD']);
      const p = tryGit(dir, ['push', '-q', r.remote, `${merged}:refs/heads/${target}`]);
      if (p.code === 0) return merged;
      if (n >= 2) throw codedError('MERGE_RACE', `${target} keeps moving: ${p.err}`);
    } finally { dropTree(r, dir); }
  }
}

/** Merge one repo's finished work, once every repo it builds on has merged. */
export async function merge(home, id, { by, repo }) {
  const { item, r, setup } = begin(home, id, repo);
  const already = actionsOf(home, id).find((a) => a.action === 'merge' && a.repo === repo);
  if (already) return { ...already, already: true };
  const { d, head } = assertShippable(home, item, r);
  if (d.action !== 'ship') throw codedError('OWNER_FIRST', d.reasons.join('; '));
  for (const before of item.repos.slice(0, item.repos.indexOf(r))) {
    if (!actionsOf(home, id).some((a) => a.action === 'merge' && a.repo === before.name)) throw codedError('OUT_OF_ORDER', `${before.name} merges before ${repo}`);
  }
  let merged;
  if (setup.shipping.merge.method === 'direct') merged = await mergeDirect(home, item, r, setup, head);
  else {
    const a = await loadAdapter(r.dir, { home });
    const pr = prOf(home, id, repo);
    if (!pr) throw codedError('NO_PR', `open ${repo}'s PR first`);
    const st = await a.prStatus({ dir: r.dir, pr: pr.pr });
    if (st.state !== 'merged') {
      const yes = new Set(st.votes.filter((v) => v.vote === 'approve').map((v) => v.by));
      const why = [st.state !== 'open' && `the PR is ${st.state}`, st.draft && 'the PR is still a draft', st.head !== head && 'the PR isn\'t at the commit the gates passed',
        st.votes.some((v) => v.vote === 'reject' || v.vote === 'wait') && 'someone asked for changes', yes.size < setup.shipping.merge.votes && `it has ${yes.size} of ${setup.shipping.merge.votes} approvals`,
        st.mergeable !== true && (st.mergeable === false ? 'it conflicts' : 'the platform hasn\'t said whether it merges cleanly yet'),
        ...st.checks.filter((c) => c.state !== 'pass').map((c) => `${c.name} is ${c.state}`)].filter(Boolean);
      if (why.length) throw codedError(st.mergeable === false ? 'MERGE_CONFLICT' : 'PR_NOT_READY', `${repo}: ${why.join('; ')}`);
      assertOwns(home, loadItem(home, id)); assertOpen(loadItem(home, id));
      await a.mergePr({ dir: r.dir, pr: pr.pr, head });
    }
    git(r.dir, ['fetch', '-q', r.remote]);
    merged = remoteSha(r.dir, r.remote, r.target);
  }
  const rec = { action: 'merge', by, repo, target: r.target, sha: head, merged };
  logAction(home, id, rec);
  await finishIfShipped(home, id);
  return rec;
}

/** Run one configured release, once per item, after its repo merged. */
export async function release(home, id, { by, repo, name }) {
  const { item, r, setup } = begin(home, id, repo);
  const rel = setup.shipping.releases.find((x) => x.name === name);
  if (!rel) throw codedError('NO_RELEASE', `${repo}'s setup has no release ${name} (${setup.shipping.releases.map((x) => x.name).join(', ') || 'none'})`);
  const log = actionsOf(home, id);
  const m = log.find((a) => a.action === 'merge' && a.repo === repo);
  if (!m) throw codedError('MERGE_FIRST', `${repo} hasn't merged`);
  const mine = log.filter((a) => a.repo === repo && a.name === name);
  if (mine.some((a) => a.action === 'release')) return { action: 'release', repo, name, already: true };
  if (mine.at(-1)?.action === 'release-start') throw codedError('RELEASE_UNKNOWN', `an earlier ${name} run never reported back: the owner checks what is live before anyone runs it again`);
  for (const before of setup.shipping.releases.slice(0, setup.shipping.releases.indexOf(rel))) {
    if (!log.some((a) => a.action === 'release' && a.repo === repo && a.name === before.name)) throw codedError('OUT_OF_ORDER', `${before.name} releases before ${name}`);
  }
  let approval = 'this repo ships automatically';
  if (rel.owner || setup.shipping.mode !== 'auto') {
    const subject = item.repos.map((x) => `${x.name}@${log.find((a) => a.action === 'merge' && a.repo === x.name)?.sha ?? heads(item)[x.name]}`).join(',');
    if (ownerApproved(home, id, `release:${name}`, subject)) approval = 'the owner approved it';
    else {
      const standing = decide(home, id).consequential.length === 0 && findApproval(home, { action: 'release', repo, name });
      if (!standing) throw codedError('OWNER_FIRST', `releasing ${repo} to ${name} needs the owner`);
      approval = `standing approval ${(await useApproval(home, { action: 'release', repo, name }, id)).id}`;
    }
  }
  logAction(home, id, { action: 'release-start', by, repo, name, merged: m.merged, approval });
  const dir = scratchTree(home, item, r, m.merged, 'release');
  try {
    const res = shell(rel.command, { cwd: dir, env: { FACTORY_COMMIT: m.merged, FACTORY_RELEASE: name, FACTORY_ITEM: id } });
    logAction(home, id, { action: res.code === 0 ? 'release' : 'release-failed', by, repo, name, merged: m.merged, ...(res.code === 0 ? {} : { tail: res.tail }) });
    if (res.code !== 0) throw codedError('RELEASE_FAILED', `${name} (${repo}) exited ${res.code}: ${res.tail}`);
  } finally { dropTree(r, dir); }
  await finishIfShipped(home, id);
  return { action: 'release', repo, name, commit: m.merged, approval };
}

/** Shipped: every repo merged, and every release its setup lists has run. */
async function finishIfShipped(home, id) {
  const item = loadItem(home, id); const log = actionsOf(home, id);
  const done = item.repos.every((r) => log.some((a) => a.action === 'merge' && a.repo === r.name)
    && loadSetup(r.dir).setup.shipping.releases.every((x) => log.some((a) => a.action === 'release' && a.repo === r.name && a.name === x.name)));
  await setState(home, id, done ? 'shipped' : 'shipping');
}

/** Comments and tracker changes, as written by a helper or coordinator. */
export async function comment(home, id, { by, repo, textFile }) {
  const { r } = begin(home, id, repo);
  const pr = prOf(home, id, repo);
  if (!pr) throw codedError('NO_PR', `${repo} has no PR in this item`);
  await (await loadAdapter(r.dir, { home })).comment({ dir: r.dir, pr: pr.pr, text: lf(readFileSync(textFile, 'utf8')) });
  logAction(home, id, { action: 'comment', by, repo, pr: pr.pr });
  return { action: 'comment', repo, pr: pr.pr };
}
export async function tracker(home, id, { by, repo, textFile, state }) {
  const { item, r } = begin(home, id, repo);
  if (!item.source) throw codedError('NO_SOURCE', `${id} has no tracker id`);
  if (!textFile && !state) throw codedError('NOTHING_TO_DO', 'give --text-file, --state, or both');
  await (await loadAdapter(r.dir, { home })).updateItem({ dir: r.dir, id: item.source, text: textFile ? lf(readFileSync(textFile, 'utf8')) : null, state: state || null });
  logAction(home, id, { action: 'tracker', by, repo, source: item.source, state: state || null });
  return { action: 'tracker', source: item.source, state: state || null };
}

const ACTS = { push, 'pr-open': prOpen, 'pr-ready': prReady, build, merge, release, comment, tracker };
cli(import.meta.url, 'act', async (argv) => {
  const { pos: [what, id], flags } = parseArgs(argv);
  if (!ACTS[what] || !id || !str(flags.by) || !str(flags.repo)) {
    console.error('usage: act.mjs push|pr-open|pr-ready|build|merge|release|comment|tracker <item> --repo R --by <session> [--name N] [--body-file F] [--text-file F] [--state S] [--home H]');
    return 2;
  }
  print(await ACTS[what](str(flags.home), id, { by: str(flags.by), repo: str(flags.repo), name: str(flags.name), bodyFile: str(flags['body-file']), textFile: str(flags['text-file']), state: str(flags.state) }));
  return 0;
});
