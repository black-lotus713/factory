#!/usr/bin/env node
// Build every repo of an item together before anything merges (D79). In build order: put in the previews of the repos
// it depends on, build it, and publish a pre-release of it for the next one. A version that isn't a pre-release is refused.
import { mkdirSync, rmSync } from 'node:fs';
import { cli, codedError, existsSync, git, homeDir, parseArgs, path, print, shell, str, tryGit } from './lib/common.mjs';
import { itemDir, loadItem, heads, subjectOf } from './item.mjs';
import { loadSetup } from './setup.mjs';
import { recordRun } from './gates.mjs';
import { withSlot } from './slot.mjs';

export const envName = (repo) => `FACTORY_PREVIEW_${repo.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
export const previewVersion = (item, commit) => `0.0.0-${item.id.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.g${commit.slice(0, 10)}`;
export const isPreRelease = (v) => /^\d+\.\d+\.\d+-[0-9A-Za-z.-]+$/.test(v);

/** A throwaway copy of a repo at a commit. */
export function scratchTree(home, item, r, commit, label) {
  const dir = path.join(itemDir(home, item.id), 'scratch', 'runs', `${label}-${r.name}-${process.pid}`);
  dropTree(r, dir);
  mkdirSync(path.dirname(dir), { recursive: true });
  git(r.dir, ['worktree', 'add', '-q', '--detach', dir, commit]);
  return dir;
}
export function dropTree(r, dir) {
  if (existsSync(dir)) { tryGit(r.dir, ['worktree', 'remove', '--force', dir]); rmSync(dir, { recursive: true, force: true }); }
  tryGit(r.dir, ['worktree', 'prune']);
}
/** The preview versions every repo of the item would have at these commits, as environment variables. */
export function previewEnv(item, h) {
  return Object.fromEntries(item.repos.filter((r) => loadSetup(r.dir).setup.preview?.publish).map((r) => [envName(r.name), previewVersion(item, h[r.name])]));
}

export async function runPreview(home, id, { by } = {}) {
  const item = loadItem(home, id);
  const sub = subjectOf(item); const h = heads(item);
  const env = { FACTORY_HOME: homeDir(home) }; const steps = [];
  let ok = true;
  await withSlot(homeDir(home), `${id}-preview`, async () => {
    for (const r of item.repos) {
      const { setup } = loadSetup(r.dir);
      if (!setup.preview) throw codedError('NO_PREVIEW', `${r.name}'s setup has no preview commands: a multi-repo item can't be proven together without them`);
      const version = previewVersion(item, h[r.name]);
      if (!isPreRelease(version)) throw codedError('NOT_A_PREVIEW', `${version} is not a pre-release version`);
      const dir = scratchTree(home, item, r, h[r.name], 'preview');
      try {
        for (const [step, cmd] of [['prepare', setup.tests.prepare], ['consume', Object.keys(env).length > 1 ? setup.preview.consume : ''], ['build', setup.preview.build], ['publish', setup.preview.publish]]) {
          if (!cmd) continue;
          const res = shell(cmd, { cwd: dir, env: { ...env, FACTORY_PREVIEW_VERSION: version } });
          steps.push({ repo: r.name, step, ok: res.code === 0, ...(res.code === 0 ? {} : { tail: res.tail }) });
          if (res.code !== 0) { ok = false; return; }
        }
      } finally { dropTree(r, dir); }
      if (setup.preview.publish) env[envName(r.name)] = version;
    }
  });
  return recordRun(home, id, { gate: 'preview', by, subject: sub, verdict: ok ? 'pass' : 'fail', steps });
}

cli(import.meta.url, 'preview', async (argv) => {
  const { pos: [id], flags } = parseArgs(argv);
  if (!id || !str(flags.by)) { console.error('usage: preview.mjs <item> --by S [--home H]'); return 2; }
  const r = await runPreview(str(flags.home), id, { by: str(flags.by) });
  print(r); return r.verdict === 'pass' ? 0 : 1;
});
