#!/usr/bin/env node
// Setup's hands (skills/setup-repo): look at a repo and draft the questions; then write the answered setup to factory/adopt.
import { mkdirSync, writeFileSync } from 'node:fs';
import { cli, codedError, existsSync, git, globMatch, homeDir, lf, parseArgs, path, print, readFileSync, str, tryGit } from './lib/common.mjs';
import { ADAPTER_FILE, DEFAULTS, normalizeSetup, SETUP_FILE } from './setup.mjs';
import { acquireConfigLease, commitFactory, ensureWorktree, releaseConfigLease } from './factory-commit.mjs';
import { sha256 } from './lib/fsutil.mjs';

const SENSITIVE = [['payments', /pay|billing|invoice|charge|refund|stripe|checkout/i], ['sign-in and permissions', /auth|login|session|permission|role|oauth|token/i], ['data migrations', /migrat|schema/i], ['deleting data', /delete|purge|erase/i], ['email and messages', /mail|sms|notif/i]];

export function scan(repo) {
  const files = git(repo, ['ls-files']).split('\n').filter(Boolean);
  const url = tryGit(repo, ['remote', 'get-url', 'origin']).out.replace(/\/\/[^@/]*@/, '//');
  const platform = /github\.com/i.test(url) ? 'github' : /dev\.azure\.com|visualstudio\.com/i.test(url) ? 'azure-devops' : /gitlab/i.test(url) ? 'gitlab' : /bitbucket/i.test(url) ? 'bitbucket' : null;
  const branches = tryGit(repo, ['for-each-ref', '--format=%(refname:lstrip=3)', 'refs/remotes/origin']).out.split('\n').filter((b) => b && b !== 'HEAD' && !b.includes('/'));
  const main = tryGit(repo, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']).out.replace(/^origin\//, '') || null;
  const pkg = files.includes('package.json') ? JSON.parse(readFileSync(path.join(repo, 'package.json'), 'utf8')) : null;
  const tests = pkg ? Object.entries(pkg.scripts || {}).filter(([k]) => /test|e2e|spec|check|lint/i.test(k)).map(([k, v]) => ({ command: `npm run ${k}`, runs: v }))
    : files.some((f) => /\.(sln|slnx|csproj)$/.test(f)) ? [{ command: 'dotnet test', runs: 'the solution\'s tests' }] : files.some((f) => /pyproject\.toml|pytest\.ini/.test(f)) ? [{ command: 'pytest', runs: 'the python tests' }] : files.includes('go.mod') ? [{ command: 'go test ./...', runs: 'the go tests' }] : [];
  const code = files.filter((f) => /\.(m?[jt]sx?|cs|py|go|java|rb|php|sql|rs|kt|vue|svelte)$/i.test(f) && !/(^|\/)(tests?|__tests__|spec|e2e|fixtures)\//i.test(f));
  const sensitive = SENSITIVE.map(([name, re]) => ({ name, files: code.filter((f) => re.test(f)).slice(0, 12) })).filter((s) => s.files.length);
  const found = {
    repo: path.basename(repo), remote: url || null, platform, adapter: platform === 'github' ? 'shipped' : 'setup writes one', main_branch: main, branches,
    rule_files: files.filter((f) => ['CLAUDE.md', '**/CLAUDE.md', 'AGENTS.md', '**/AGENTS.md', '.claude/rules/**', '.github/copilot-instructions.md', 'CONTRIBUTING.md', '.cursor/rules/**', '.cursorrules', 'docs/**/*standard*', 'docs/**/*convention*'].some((g) => globMatch(g, f))),
    tests, builds: files.filter((f) => /^\.github\/workflows\/.*\.ya?ml$|azure-pipelines.*\.ya?ml$|^\.gitlab-ci\.yml$|Jenkinsfile|docker-compose.*\.ya?ml$|(^|\/)Dockerfile$/i.test(f)),
    end_to_end: files.filter((f) => /playwright\.config|cypress\.config|(^|\/)e2e\//i.test(f)).slice(0, 8), sensitive, profile: files.some((f) => /^\.factory\/profile-v/.test(f)),
  };
  const q = [
    ['platform', 'Where do the code, the work items, and the builds live?', platform || 'not clear from the remote'],
    ['shipping', 'Walk me through what happens today from finished code to live: branches, who has to approve, and each environment.', `main branch ${main}; branches ${branches.join(', ') || 'none seen'}; pipelines ${found.builds.join(', ') || 'none'}`],
    ['consequential', 'What would you never want to ship without a person looking, and where does it live?', sensitive.map((s) => `${s.name}: ${s.files.slice(0, 3).join(', ')}`).join('; ') || 'nothing obvious by name'],
    ['auto', 'When a change is proven and touches none of that, should it ship by itself, or do you approve every merge?', 'the default is that you approve every merge'],
    ['core_flows', 'What do people come to this product to do? Those flows always get an end-to-end test.', found.end_to_end.join(', ') || 'no end-to-end tests seen'],
    ['tests', 'Which command runs everything, what kinds of tests do you have, lowest level first, and what does a fresh copy need before they run?', tests.map((t) => `${t.command} (${t.runs})`).join('; ') || 'none seen'],
    ['preview', 'Is this ever changed together with another repo? If so, how is it built, and how could the other pick up a pre-release?', pkg?.name ? `package ${pkg.name}` : 'no package name seen'],
    ['rules', 'Which files hold your rules, and which may only you change?', found.rule_files.join(', ') || 'none seen'],
    ['off_limits', 'Which hosts, tools, or commands must no session ever touch?', 'production access is always blocked'],
  ].map(([id, ask, saw]) => ({ id, ask, saw }));
  return { found, questions: q, defaults: DEFAULTS };
}

export async function write(repoArg, { setupFile, adapterFile, push = false, home, base = 'main' } = {}) {
  const repo = path.resolve(repoArg);
  const setup = normalizeSetup(JSON.parse(readFileSync(setupFile, 'utf8')));
  const from = ['gate', base, 'master'].find((b) => tryGit(repo, ['rev-parse', '--verify', '-q', `refs/heads/${b}`]).code === 0 || tryGit(repo, ['rev-parse', '--verify', '-q', `refs/remotes/origin/${b}`]).code === 0);
  const wt = ensureWorktree(repo, { name: 'adopt', base: from, home: homeDir(home) });
  const holder = `setup-${process.pid}`; const o = { holder, home: homeDir(home), base: from };
  await acquireConfigLease(wt.worktree, { ...o, pid: process.pid });
  try {
    mkdirSync(path.join(wt.worktree, '.factory'), { recursive: true });
    writeFileSync(path.join(wt.worktree, SETUP_FILE), `${JSON.stringify(setup, null, 2)}\n`);
    let adapter = null;
    if (adapterFile) {
      const text = lf(readFileSync(adapterFile, 'utf8'));
      for (const fn of ['openPr', 'markReady', 'prStatus', 'mergePr', 'comment', 'queueBuild', 'updateItem']) if (!new RegExp(`export\\s+(async\\s+)?(function|const|let)\\s+${fn}\\b`).test(text)) throw codedError('BAD_ADAPTER', `the adapter doesn't export ${fn}`);
      writeFileSync(path.join(wt.worktree, ADAPTER_FILE), text); adapter = sha256(text);
    } else if (!existsSync(path.join(wt.worktree, ADAPTER_FILE)) && setup.platform !== 'github') throw codedError('NO_ADAPTER', `platform ${setup.platform} needs --adapter`);
    const c = await commitFactory(wt.worktree, { ...o, message: `factory: setup for ${setup.repo}`, push });
    return { worktree: wt.worktree, branch: wt.branch, committed: c.committed, commit: c.commit, pushed: !!c.pushed, adapter };
  } finally { await releaseConfigLease(wt.worktree, { holder, home: homeDir(home) }); }
}

cli(import.meta.url, 'interview', async (argv) => {
  const { pos: [cmd, repo], flags } = parseArgs(argv);
  if (cmd === 'scan' && repo) { print(scan(path.resolve(repo))); return 0; }
  if (cmd === 'write' && repo && str(flags.setup)) { print(await write(repo, { setupFile: str(flags.setup), adapterFile: str(flags.adapter), push: flags.push === true, home: str(flags.home), base: str(flags.base) })); return 0; }
  console.error('usage: interview.mjs scan <repo> | write <repo> --setup F [--adapter F] [--push] [--base main] [--home H]');
  return 2;
});
