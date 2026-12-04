#!/usr/bin/env node
// Start an effort on an adopted repo: the steps of README "Start an effort", as a library and a CLI.
// The installed `orchestrate` skill (tools/install.mjs) drives this script; tools/dry-run.mjs reuses its pieces.
//
//   1. The repo is adopted: its factory branch start (factory/<effort>, else the base, default the gate) holds a
//      `.factory/profile-vN.yaml` (NOT_ADOPTED otherwise; nothing is created).
//   2. The effort folder <FACTORY_HOME>\efforts\<repo>\<effort>\ (README.md from --readme, briefs, sessions, status,
//      issues, decisions.jsonl) and its factory worktree (tools/factory-commit.mjs ensure; branch factory/<effort>).
//   3. Authority: rendered from the worktree's profile plus Patrick's per-effort grants (K, L and M are never
//      grantable; the orchestrator holds no category). An existing version with the same grants is reused;
//      different grants before the launch write the next version (versions are never edited).
//   4. The orchestrator brief (briefs/orchestrator.md with briefs/core.md), sessions\<name>.parent and state.md.
//   5. Trust (spike T1: ~/.claude.json, fails closed), then `claude --bg ...` from the main checkout, with the brief
//      as a file and no quotes in the prompt. --print does 1-4 and prints the launch command instead (no session).
//
// Writes nothing in the repo's main checkout (git's worktree list only) and never touches `.factory` (no lease).
// Launching starts a REAL background Claude Code session, which costs money: Patrick runs it.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { codedError } from './lib/fsutil.mjs';
import { ensureWorktree, factoryWorktreePath, factoryBranch, factoryHome } from './factory-commit.mjs';
import { loadProfile, loadAuthority, renderAuthority, writeAuthorityVersion, PATRICK_ONLY } from './profile.mjs';

/** The base factory: FACTORY_DIR if set, else the folder this script lives in (C:\factory). */
export const factoryDir = () => path.resolve(process.env.FACTORY_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));

/** Effort names the factory uses for its own branches: factory/adopt (tuning) and factory/install (the launcher). */
export const RESERVED_EFFORTS = Object.freeze(['adopt', 'install']);

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, ...opts });
  if (r.error) throw r.error;
  return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}
const gitOk = (cwd, args) => run('git', args, { cwd });
const refExists = (cwd, ref) => gitOk(cwd, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]).code === 0;
const readJson = (file, fallback) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; } };

// ---------- trust (spike T1) ----------

/** true / false from ~/.claude.json (the folder or an ancestor accepted the trust prompt); null if unknown. */
export function isTrusted(dir, { configFile = path.join(os.homedir(), '.claude.json') } = {}) {
  const cfg = readJson(configFile, null);
  if (!cfg || typeof cfg.projects !== 'object' || !cfg.projects) return null;
  const norm = (p) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const target = norm(path.resolve(dir));
  for (const [key, val] of Object.entries(cfg.projects)) {
    if (!val || val.hasTrustDialogAccepted !== true) continue;
    const k = norm(key);
    if (target === k || target.startsWith(`${k}/`)) return true;
  }
  return false;
}

export function trustInstructions(dir, again = 'run the same command again') {
  return `
The folder is not trusted yet (or trust could not be confirmed). A background session cannot accept the
trust prompt itself, so it would fail with "Workspace not trusted" (spike T1). Once, by hand:

  cd ${dir}
  claude

Accept the trust prompt, exit that session (/exit), then ${again}.
Worktrees under the repo inherit its trust.`;
}

// ---------- briefs ----------

/** Render briefs/<role>.md with briefs/core.md in place of {{core}}; every other placeholder must have a value. */
export function renderBrief(role, vars, { factory = factoryDir() } = {}) {
  const core = readFileSync(path.join(factory, 'briefs', 'core.md'), 'utf8');
  let text = readFileSync(path.join(factory, 'briefs', `${role}.md`), 'utf8').split('{{core}}').join(core);
  const missing = new Set();
  text = text.replace(/\{\{([a-z_]+)\}\}/g, (m, k) => {
    if (!(k in vars)) { missing.add(k); return m; }
    return String(vars[k]);
  });
  if (missing.size) throw codedError('BRIEF_PLACEHOLDER', `brief ${role}: no value for ${[...missing].join(', ')}`);
  return text;
}

export function checksText(profile) {
  const checks = profile?.checks || [];
  if (!checks.length) return 'none declared in the profile';
  return checks.map((c) => `${c.name}: ${c.command}${c.heavy ? ' (heavy)' : ''}`).join('; ');
}

/** The orchestrator brief's placeholder values (docs/design.md 9.4). */
export function orchestratorVars({ name, effort, repoName, repoDir, effortDir, home, factory = factoryDir(), worktree,
  profile, authority, gate = 'gate', main = 'main', maxParallel = 3, roleSection }) {
  return {
    role: 'orchestrator',
    session_name: name,
    parent: 'patrick',
    model: 'opus',
    effort,
    repo: repoName,
    repo_dir: repoDir,
    work_item: 'the whole effort (README.md)',
    worktree: 'none: you run in the main checkout and never edit it',
    branch: 'none',
    gate_branch: gate,
    main_branch: main,
    effort_dir: effortDir,
    status_dir: path.join(effortDir, 'status'),
    factory_home: home,
    factory_dir: factory,
    factory_url: pathToFileURL(factory).href,
    authority_file: authority.path,
    categories: 'none',
    authority_quote: `You hold no category. The file's grants (json block): ${JSON.stringify(authority.data.grants)}`,
    profile_file: profile.path,
    decisions_file: path.join(worktree, '.factory', 'decisions.jsonl'),
    factory_wt: worktree,
    checks: checksText(profile.profile),
    max_parallel: maxParallel,
    role_section: roleSection,
  };
}

// ---------- launch ----------

// claude is an npm shim (.cmd/.ps1) on Windows, so it runs through the shell. The launch prompt must hold no
// quotes or shell metacharacters (spike: quoting breaks prompts), so it is checked against a plain charset.
export const PROMPT_OK = /^[A-Za-z0-9 .,:;\\/_-]+$/;
export const quoteArg = (a) => (/^[A-Za-z0-9_\-.:\\/=,]+$/.test(a) ? a : `"${a}"`);
export const commandLine = (args) => ['claude', ...args.map(quoteArg)].join(' ');

export function claude(args, opts = {}) {
  const r = spawnSync(commandLine(args), { encoding: 'utf8', windowsHide: true, shell: true, ...opts });
  if (r.error) throw r.error;
  return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

export function launchPrompt({ name, effort, repo, authorityPath, briefPath }) {
  const p = `You are orchestrator ${name} for effort ${effort} on repo ${repo}, started by Patrick. `
    + `The approved authority file ${authorityPath} grants you no categories: you manage only. `
    + `Read your brief at ${briefPath} and follow it.`;
  if (!PROMPT_OK.test(p)) throw codedError('BAD_PROMPT', `launch prompt has characters a shell could break: ${p}`);
  return p;
}

/** The orchestrator's launch arguments (run from the repo's main checkout). */
export function launchArgs({ name, effortDir, home, prompt, model = 'opus', effortLevel = 'high' }) {
  return ['--bg', '--name', name, '--model', model, '--effort', effortLevel,
    '--add-dir', effortDir, path.join(home, 'machine'), '--permission-mode', 'auto', prompt];
}

/** The session id from `claude --bg` output (`backgrounded · <id> · <name>`), or null. */
export const launchedId = (out) => (String(out).match(/backgrounded\W+([0-9a-f]{6,})/i) || [])[1] || null;

// ---------- the effort ----------

/** The repo's main checkout (from any of its worktrees). */
export function mainCheckout(dir) {
  const r = gitOk(path.resolve(dir), ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (r.code !== 0) throw codedError('NOT_A_REPO', `${dir} is not a git repository`);
  const common = path.resolve(r.out);
  if (path.basename(common).toLowerCase() !== '.git') throw codedError('NOT_A_REPO', `${dir}: no main checkout (bare repository ${common})`);
  return path.dirname(common);
}

/** Refuse (NOT_ADOPTED) unless the ref factory/<effort> would start from holds a profile version. Returns the ref. */
export function assertAdopted(repo, { effort, base = 'gate', remote = 'origin', home } = {}) {
  const wt = factoryWorktreePath(repo, effort, { home });
  if (existsSync(wt)) return 'worktree';
  const branch = factoryBranch(effort);
  const from = [`refs/heads/${branch}`, `refs/remotes/${remote}/${branch}`, `refs/heads/${base}`, `refs/remotes/${remote}/${base}`]
    .find((r) => refExists(repo, r));
  if (!from) throw codedError('NO_BASE', `no branch ${base} (local or ${remote}/${base}) to start ${branch} from; pass --base`);
  const files = gitOk(repo, ['ls-tree', '-r', '--name-only', from, '--', '.factory']).out.split('\n');
  if (!files.some((f) => /^\.factory\/profile-v\d+\.yaml$/.test(f.trim()))) {
    throw codedError('NOT_ADOPTED', `${from} has no .factory/profile-vN.yaml: adopt the repo first (tune-categories), and merge `
      + `factory/adopt into ${base} or pass --base factory/adopt`);
  }
  return from;
}

/** Parse and check Patrick's per-effort grants: role -> letters. K, L and M never; the orchestrator holds none. */
export function checkEffortGrants(grants) {
  if (!grants || typeof grants !== 'object' || Array.isArray(grants)) throw codedError('BAD_GRANTS', 'grants must be a JSON object: role -> [categories]');
  for (const [who, cats] of Object.entries(grants)) {
    if (!Array.isArray(cats)) throw codedError('BAD_GRANTS', `grants for ${who} must be a list of categories`);
    const klm = cats.filter((c) => PATRICK_ONLY.includes(c));
    if (klm.length) throw codedError('FORBIDDEN_GRANT', `${klm.join(', ')} for ${who}: K, L and M are Patrick's and never grantable`);
    if (who === 'orchestrator' && cats.length) throw codedError('ORCHESTRATOR_GRANT', 'the orchestrator manages only: it holds no category');
  }
  return grants;
}

const sameGrants = (a, b) => {
  const norm = (g) => JSON.stringify(Object.keys(g).sort().map((k) => [k, [...new Set(g[k])].sort()]));
  return norm(a) === norm(b);
};

function roleSectionFor({ effortDir, authority }) {
  return [
    '## This effort',
    '',
    `- Read ${path.join(effortDir, 'README.md')} first: the goal, scope, items, their dependencies and the effort rules.`,
    `- Grants in ${authority.path} (approved by Patrick): ${JSON.stringify(authority.data.grants)}. Never more; a new`,
    '  grant comes only through growth (Patrick\'s answer, a new authority version).',
    '- Patrick started you with the orchestrate skill (tools/start-effort.mjs). You are the first orchestrator of',
    '  this effort: after the restart protocol (nothing to match yet), start the work.',
  ].join('\n');
}

function initialState(name, effort, repoName) {
  return `orchestrator_name: ${name}
orchestrator_id: pending

# State: effort ${effort} on ${repoName}

last reconciled: never

## Graph

(not built yet: from README.md)

## Sessions

| name | id | role | parent | state |
|---|---|---|---|---|

## Holds

none
`;
}

const stateId = (file) => (existsSync(file) ? (readFileSync(file, 'utf8').match(/^orchestrator_id:\s*(\S+)\s*$/m) || [])[1] || null : null);

/**
 * Steps 1-4 (no session is launched). Returns everything the launch needs, including the command line.
 * opts: effort, name (default <effort>-orch), grants (object), readme (file to copy to README.md), base (factory
 * branch start, default the gate), gate, main, remote, home, maxParallel.
 */
export function prepareEffort(repoArg, opts = {}) {
  const { effort } = opts;
  factoryBranch(effort); // validates the name
  if (RESERVED_EFFORTS.includes(effort)) throw codedError('RESERVED_NAME', `"${effort}" is the factory's own branch name; pick another effort name`);
  const name = opts.name || `${effort}-orch`;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw codedError('BAD_NAME', `invalid session name ${JSON.stringify(name)}`);
  const home = path.resolve(factoryHome(opts.home));
  const gate = opts.gate || 'gate';
  const base = opts.base || gate;
  const remote = opts.remote || 'origin';
  const repo = mainCheckout(repoArg);
  const repoName = path.basename(repo);
  const effortDir = path.dirname(factoryWorktreePath(repo, effort, { home }));
  const stateFile = path.join(effortDir, 'state.md');
  const id = stateId(stateFile);
  if (id && id !== 'pending') {
    throw codedError('ALREADY_STARTED', `effort ${effort} already has orchestrator ${id} (${stateFile}); a restart follows the restart protocol, not start-effort`);
  }
  if (opts.grants !== undefined) checkEffortGrants(opts.grants);

  // 1. adopted?
  assertAdopted(repo, { effort, base, remote, home });

  // 2. effort folder and factory worktree
  for (const d of ['briefs', 'sessions', 'status', 'issues']) mkdirSync(path.join(effortDir, d), { recursive: true });
  const readmeFile = path.join(effortDir, 'README.md');
  if (opts.readme) writeFileSync(readmeFile, readFileSync(path.resolve(opts.readme), 'utf8'), 'utf8');
  if (!existsSync(path.join(effortDir, 'decisions.jsonl'))) appendFileSync(path.join(effortDir, 'decisions.jsonl'), '', 'utf8');
  const wt = ensureWorktree(repo, { name: effort, base, remote, home });
  const profile = loadProfile(wt.worktree);
  if (!profile) throw codedError('NOT_ADOPTED', `no profile in ${path.join(wt.worktree, '.factory')}: adopt the repo first`);

  // 3. authority
  let authority = loadAuthority(effortDir);
  let wroteAuthority = false;
  if (opts.grants !== undefined && (!authority || !sameGrants(authority.data.grants, opts.grants))) {
    const text = renderAuthority(profile.profile, {
      effort, version: (authority?.version || 0) + 1, grants: opts.grants, profile_version: profile.version,
    });
    writeAuthorityVersion(effortDir, text);
    authority = loadAuthority(effortDir);
    wroteAuthority = true;
  }
  if (!authority) throw codedError('NO_AUTHORITY', `no authority file in ${effortDir}: pass Patrick's grants (--grants or --grants-file)`);

  // 4. brief, parent, state
  const briefPath = path.join(effortDir, 'briefs', `${name}.md`);
  const vars = orchestratorVars({
    name, effort, repoName, repoDir: repo, effortDir, home, worktree: wt.worktree, profile, authority,
    gate, main: opts.main || 'main', maxParallel: opts.maxParallel || 3, roleSection: roleSectionFor({ effortDir, authority }),
  });
  writeFileSync(briefPath, renderBrief('orchestrator', vars), 'utf8');
  writeFileSync(path.join(effortDir, 'sessions', `${name}.parent`), 'patrick\n', 'utf8');
  if (!existsSync(stateFile)) writeFileSync(stateFile, initialState(name, effort, repoName), 'utf8');
  mkdirSync(path.join(home, 'machine'), { recursive: true });

  const prompt = launchPrompt({ name, effort, repo: repoName, authorityPath: authority.path, briefPath });
  const args = launchArgs({ name, effortDir, home, prompt });
  return {
    repo, repoName, effort, name, home, effortDir, worktree: wt.worktree, branch: wt.branch, profile: profile.path,
    authority: authority.path, wroteAuthority, grants: authority.data.grants, brief: briefPath, state: stateFile,
    readme: existsSync(readmeFile) ? readmeFile : null, trusted: isTrusted(repo), args, command: commandLine(args), cwd: repo,
  };
}

/** Step 5: launch the prepared orchestrator. Fails closed on trust; records the id in state.md. Returns the id. */
export function launchOrchestrator(prep) {
  if (!prep.readme) throw codedError('NO_README', `${path.join(prep.effortDir, 'README.md')} is missing: the effort's goal, scope and items (--readme)`);
  if (prep.trusted !== true) throw codedError('NOT_TRUSTED', trustInstructions(prep.repo));
  const r = claude(prep.args, { cwd: prep.repo });
  const out = `${r.out}\n${r.err}`;
  if (/not trusted/i.test(out)) throw codedError('NOT_TRUSTED', trustInstructions(prep.repo));
  const id = launchedId(out);
  if (r.code !== 0 || !id) throw codedError('LAUNCH_FAILED', `launch failed (exit ${r.code}):\n${out}`);
  const st = readFileSync(prep.state, 'utf8');
  writeFileSync(prep.state, st.replace(/^orchestrator_id:.*$/m, `orchestrator_id: ${id}`), 'utf8');
  return id;
}

// ---------- CLI ----------

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const nxt = argv[i + 1];
      if (nxt === undefined || nxt.startsWith('--')) flags[a.slice(2)] = true;
      else { flags[a.slice(2)] = nxt; i++; }
    } else pos.push(a);
  }
  return { pos, flags };
}

const USAGE = `usage:
  start-effort.mjs <repo> --effort E [--grants '<json>' | --grants-file F] [--readme F] [--name N]
                   [--base B] [--gate gate] [--main main] [--remote origin] [--max-parallel 3] [--home H] [--print]
    Checks the repo is adopted, creates <FACTORY_HOME>\\efforts\\<repo>\\E\\ (README.md from --readme) and the factory
    worktree (factory/E from B, default the gate), renders authority from Patrick's grants (role -> categories;
    K, L and M never; reused if unchanged), the orchestrator brief, .parent and state.md, then launches
    claude --bg from the repo's main checkout. --print: everything but the launch; prints the command.
    Launching starts a real background session (costs money).`;

async function main(argv) {
  const { pos, flags } = parseArgs(argv);
  const str = (k) => (typeof flags[k] === 'string' ? flags[k] : undefined);
  if (!pos[0] || !str('effort')) { console.error(USAGE); return pos.length || Object.keys(flags).length ? 2 : 0; }
  let grants;
  if (str('grants-file')) grants = JSON.parse(readFileSync(str('grants-file'), 'utf8'));
  else if (str('grants')) grants = JSON.parse(str('grants'));
  const prep = prepareEffort(pos[0], {
    effort: str('effort'), name: str('name'), grants, readme: str('readme'), base: str('base'), gate: str('gate'),
    main: str('main'), remote: str('remote'), home: str('home'), maxParallel: str('max-parallel') ? Number(str('max-parallel')) : undefined,
  });
  const lines = [
    `factory:        ${factoryDir()}`,
    `repo:           ${prep.repo}`,
    `effort folder:  ${prep.effortDir}`,
    `README:         ${prep.readme || 'MISSING (pass --readme <file>)'}`,
    `factory wt:     ${prep.worktree} (${prep.branch})`,
    `profile:        ${prep.profile}`,
    `authority:      ${prep.authority}${prep.wroteAuthority ? ' (new: Patrick approves it before the launch)' : ''}`,
    `grants:         ${JSON.stringify(prep.grants)}`,
    `brief:          ${prep.brief}`,
    `state:          ${prep.state}`,
    `trusted:        ${prep.trusted === true ? 'yes' : prep.trusted === false ? 'NO' : 'unknown'}`,
    '',
    `launch (from ${prep.cwd}):`,
    `  ${prep.command}`,
  ];
  console.log(lines.join('\n'));
  if (flags.print === true) {
    if (prep.trusted !== true) console.log(trustInstructions(prep.repo, 'start the effort'));
    return 0;
  }
  const id = launchOrchestrator(prep);
  console.log(`\norchestrator ${prep.name} launched: id ${id}`);
  console.log(`Watch: claude attach ${prep.name}   (left arrow: agent view, Ctrl+Z: shell)`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => {
    console.error(`start-effort: ${err.code ? `${err.code}: ` : ''}${err.message}`);
    process.exitCode = err.code === 'NOT_TRUSTED' ? 2 : 1;
  });
}
