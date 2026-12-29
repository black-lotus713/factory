#!/usr/bin/env node
// Standing approvals: a yes the owner gave once, written down with its limits, so the same thing isn't asked twice
// (D80). <FACTORY_HOME>/approvals.json. Only the owner's words create one. It never covers a consequential change,
// a spec, or anything not listed in ACTIONS.
//
// Built in, needing no entry: another review after the text or the commits changed. Another review of something that
// failed and did not change always asks (gates.mjs repeatReview).
import { cli, codedError, homeDir, now, parseArgs, path, print, readJson, atomicWriteJson, str } from './lib/common.mjs';
import { withLock } from './lib/lock.mjs';

export const ACTIONS = Object.freeze(['release']);
const file = (home) => path.join(homeDir(home), 'approvals.json');
export const listApprovals = (home) => readJson(file(home), []);

export async function addApproval(home, { action, repo, name = null, words, uses, days }) {
  if (!ACTIONS.includes(action)) throw codedError('BAD_ACTION', `a standing approval covers ${ACTIONS.join(', ')}; everything else is asked each time`);
  if (!repo) throw codedError('NO_LIMIT', 'name the one repo it covers');
  if (action === 'release' && !name) throw codedError('NO_LIMIT', 'name the release it covers');
  if (!Number.isInteger(uses) || uses < 1 || uses > 100 || !(days > 0 && days <= 90)) throw codedError('NO_LIMIT', 'every standing approval has limits: --uses 1 to 100 and --days up to 90');
  if (!String(words || '').trim()) throw codedError('OWNER_WORDS', 'pass --words: what the owner said');
  return withLock(`${file(home)}.lock`, async () => {
    const all = listApprovals(home);
    const a = { id: `ok-${all.reduce((m, x) => Math.max(m, Number(x.id.slice(3)) || 0), 0) + 1}`, action, repo, name, words, by: 'owner', at: now(), uses_left: uses, expires: new Date(Date.now() + days * 864e5).toISOString(), used: [] };
    atomicWriteJson(file(home), [...all, a]);
    return a;
  });
}
export const covers = (a, { action, repo, name = null }, at = Date.now()) => a.by === 'owner' && a.action === action && a.repo === repo && (a.name === null || a.name === name) && a.uses_left > 0 && Date.parse(a.expires) > at;
export const findApproval = (home, want) => listApprovals(home).find((a) => covers(a, want)) || null;
/** Use one up. Returns the approval, or null when none covers this. */
export async function useApproval(home, want, forWhat) {
  return withLock(`${file(home)}.lock`, async () => {
    const all = listApprovals(home);
    const a = all.find((x) => covers(x, want));
    if (!a) return null;
    a.uses_left -= 1; a.used.push({ at: now(), for: forWhat });
    atomicWriteJson(file(home), all);
    return a;
  });
}
export async function removeApproval(home, id) {
  return withLock(`${file(home)}.lock`, async () => {
    const all = listApprovals(home); const left = all.filter((a) => a.id !== id);
    if (left.length === all.length) throw codedError('NO_APPROVAL', `no approval ${id}`);
    atomicWriteJson(file(home), left); return left;
  });
}

cli(import.meta.url, 'approvals', async (argv) => {
  const { pos: [cmd, id], flags } = parseArgs(argv); const home = str(flags.home);
  if (cmd === 'list') { print(listApprovals(home)); return 0; }
  if (cmd === 'add') { print(await addApproval(home, { action: str(flags.action), repo: str(flags.repo), name: str(flags.name) ?? null, words: str(flags.words), uses: Number(flags.uses), days: Number(flags.days) })); return 0; }
  if (cmd === 'remove') { print(await removeApproval(home, id)); return 0; }
  console.error('usage: approvals.mjs list | add --action release --repo R [--name N] --uses N --days N --words "<the owner\'s words>" | remove <id>');
  return 2;
});
