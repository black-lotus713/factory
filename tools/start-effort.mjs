#!/usr/bin/env node
// Start an effort on an adopted repo: the steps of README "Start an effort", as a library and a CLI.
// The installed `orchestrate` skill (tools/install.mjs) drives this script; tools/dry-run.mjs reuses its pieces.
//
//   1. The repo is adopted: its factory branch start (factory/<effort>, else the base, default the gate) holds a
//      `.factory/profile-vN.yaml` (NOT_ADOPTED otherwise; nothing is created).
//   2. The effort folder <FACTORY_HOME>\efforts\<repo>\<effort>\ (README.md from --readme, briefs, sessions, status,
//      issues, decisions.jsonl) and its factory worktree (tools/factory-commit.mjs ensure; branch factory/<effort>).
//   3. Authority: rendered from the worktree's profile plus the owner's per-effort grants (K, L and M are never
//      grantable; the orchestrator holds no category). An approved version with the same grants is reused;
//      otherwise the next version is written as a DRAFT (authority-vN.draft.md: not a version, not hashed).
//      --approve (the skill passes it only after the owner's go) turns exactly the draft they were shown into the
//      immutable authority-vN.md with approved_by/approved_at (D41). --approve needs the grants again, and they must
//      render exactly that draft (D55); approved_by is only owner or owner-direct (D53). The launch refuses
//      without an approved version.
//   4. The orchestrator brief (briefs/orchestrator.md with briefs/core.md), sessions\<name>.parent and state.md.
//   5. Trust (spike T1: ~/.claude.json, fails closed), then `claude --bg ...` from the main checkout, with the brief
//      as a file and no quotes in the prompt. --print does 1-4 and prints the launch command instead (no session).
//      After the launch the orchestrator is registered for the heartbeat hook (tools/heartbeat.mjs register: its
//      name, status dir and the printed id; D57), since a `claude --bg` session gets no FACTORY_* env. Then it is
//      checked in `claude agents --json --all` (tools/agents.mjs; D69): listed blocked (status waiting or state
//      blocked) or never alive => LAUNCH_BLOCKED / LAUNCH_NOT_ALIVE (the id stays recorded; nothing is retried).
// Warnings (never refusals): the repo's installed .claude/skills/orchestrate/SKILL.md differs from this factory's
// rendering (diff shown; D42), and the gate holds factory/install commits (tools/check-gate.mjs; an ALERT, D43).
//
// Writes nothing in the repo's main checkout (git's worktree list only) and never touches `.factory` (no lease).
// Launching starts a REAL background Claude Code session, which costs money: The owner runs it.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { codedError } from './lib/fsutil.mjs';
import { ensureWorktree, factoryWorktreePath, factoryBranch, factoryHome } from './factory-commit.mjs';
import {
  loadProfile, loadAuthority, renderAuthority, OWNER_ONLY, writeAuthorityDraft, loadAuthorityDraft, approveAuthorityDraft,
  authorityDraftPath, APPROVERS,
} from './profile.mjs';
import { renderSkill, SKILL_PATH } from './install.mjs';
import { checkGate, alertText } from './check-gate.mjs';
import { register as registerHeartbeat } from './heartbeat.mjs';
import { getHold, holdActive } from './usage-limit.mjs';
import { checkSession } from './agents.mjs';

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
export function isTrusted(dir, { configFile = process.env.FACTORY_CLAUDE_CONFIG || path.join(os.homedir(), '.claude.json') } = {}) {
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

/**
 * Folders a launch needs trusted: the repo it starts in plus every --add-dir folder (claude refuses an untrusted
 * added folder: "Added folder not trusted"). Returns the ones not confirmed trusted.
 */
export function untrustedFolders(dirs, opts) {
  return dirs.filter((d) => isTrusted(d, opts) !== true);
}

/** Trust instructions for untrusted folders; folders under FACTORY_HOME are covered by trusting FACTORY_HOME once. */
export function trustInstructionsFor(untrusted, home, again = 'run the same command again') {
  const norm = (p) => path.resolve(p).toLowerCase();
  const isUnder = (d) => Boolean(home) && norm(d).startsWith(norm(home) + path.sep);
  const targets = [...untrusted.filter((d) => !isUnder(d))];
  if (untrusted.some(isUnder)) targets.push(home);
  const steps = targets.map((d) => `  cd ${d}\n  claude`).join('\n\n');
  return [
    '',
    `Not trusted yet (or trust could not be confirmed): ${untrusted.join(', ')}.`,
    'A background session cannot accept the trust prompt itself, and claude refuses an untrusted start folder or',
    '--add-dir folder (spike T1). Once, by hand, in each folder below (trust covers everything under it):',
    '',
    steps,
    '',
    `Accept the trust prompt, exit that session (/exit), then ${again}.`,
  ].join('\n');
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
    parent: 'owner',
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
  const p = `You are orchestrator ${name} for effort ${effort} on repo ${repo}, started by the owner. `
    + `The approved authority file ${authorityPath} grants you no categories: you manage only. `
    + `Read your brief at ${briefPath} and follow it.`;
  if (!PROMPT_OK.test(p)) throw codedError('BAD_PROMPT', `launch prompt has characters a shell could break: ${p}`);
  return p;
}

/** The orchestrator's launch arguments (run from the repo's main checkout). */
export function launchArgs({ name, effortDir, home, prompt, model = 'opus', effortLevel = 'medium' }) {
  return ['--bg', '--name', name, '--model', model, '--effort', effortLevel,
    '--add-dir', effortDir, path.join(home, 'machine'), '--permission-mode', 'auto', prompt];
}

/** The session id from `claude --bg` output (`backgrounded · <id> · <name>`), or null. */
export const launchedId = (out) => (String(out).match(/backgrounded\W+([0-9a-f]{6,})/i) || [])[1] || null;

// ---------- the installed launcher (D42) ----------

/**
 * Compare the repo's installed launcher (main checkout, .claude/skills/orchestrate/SKILL.md) with this factory's
 * rendering. Returns { status: 'same' | 'missing' | 'different', file, diff }. Warns only; never refuses.
 */
export function checkInstalledSkill(repo, { factory = factoryDir() } = {}) {
  const file = path.join(repo, ...SKILL_PATH.split('/'));
  if (!existsSync(file)) return { status: 'missing', file, diff: '' };
  const lf = (t) => t.replace(/\r\n/g, '\n');
  const installed = lf(readFileSync(file, 'utf8'));
  const expected = lf(renderSkill({ factory }));
  if (installed === expected) return { status: 'same', file, diff: '' };
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'factory-skill-'));
  try {
    writeFileSync(path.join(tmp, 'installed'), installed, 'utf8');
    writeFileSync(path.join(tmp, 'factory'), expected, 'utf8');
    const r = run('git', ['diff', '--no-index', '--no-color', '--', 'installed', 'factory'], { cwd: tmp });
    return { status: 'different', file, diff: r.out || '(texts differ)' };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function skillWarning(check) {
  if (check.status === 'same') return '';
  if (check.status === 'missing') {
    return `WARNING: ${check.file} is not installed in the main checkout (tools/install.mjs, then the owner merges factory/install).`;
  }
  return [`WARNING: ${check.file} differs from this factory's launcher (${factoryDir()}).`,
    'Re-run tools/install.mjs to update factory/install, then the owner merges it. Not refused. Diff (installed -> factory):',
    check.diff].join('\n');
}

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

/** Parse and check the owner's per-effort grants: role -> letters. K, L and M never; the orchestrator holds none. */
export function checkEffortGrants(grants) {
  if (!grants || typeof grants !== 'object' || Array.isArray(grants)) throw codedError('BAD_GRANTS', 'grants must be a JSON object: role -> [categories]');
  for (const [who, cats] of Object.entries(grants)) {
    if (!Array.isArray(cats)) throw codedError('BAD_GRANTS', `grants for ${who} must be a list of categories`);
    const klm = cats.filter((c) => OWNER_ONLY.includes(c));
    if (klm.length) throw codedError('FORBIDDEN_GRANT', `${klm.join(', ')} for ${who}: K, L and M are the owner's and never grantable`);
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
    `- Grants in ${authority.path} (approved by the owner): ${JSON.stringify(authority.data.grants)}. Never more; a new`,
    '  grant comes only through growth (the owner\'s answer, a new authority version).',
    '- the owner started you with the orchestrate skill (tools/start-effort.mjs). You are the first orchestrator of',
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
  // --approve approves only what the owner was shown: their grants must be given again and render exactly the draft (D55).
  if (opts.approve && opts.grants === undefined) {
    throw codedError('GRANTS_REQUIRED', '--approve needs the grants again (--grants or --grants-file), exactly as for --print: they must render the draft the owner approved');
  }
  const approvedBy = opts.approvedBy ?? 'owner';
  if (opts.approve && !APPROVERS.includes(approvedBy)) {
    throw codedError('INVALID_APPROVER', `--approved-by must be ${APPROVERS.join(' or ')} (only the owner approves authority), got ${JSON.stringify(approvedBy)}`);
  }

  // 1. adopted?
  assertAdopted(repo, { effort, base, remote, home });

  // 2. effort folder and factory worktree
  for (const d of ['briefs', 'sessions', 'status', 'issues', 'inbox']) mkdirSync(path.join(effortDir, d), { recursive: true });
  const readmeFile = path.join(effortDir, 'README.md');
  if (opts.readme) writeFileSync(readmeFile, readFileSync(path.resolve(opts.readme), 'utf8'), 'utf8');
  if (!existsSync(path.join(effortDir, 'decisions.jsonl'))) appendFileSync(path.join(effortDir, 'decisions.jsonl'), '', 'utf8');
  const wt = ensureWorktree(repo, { name: effort, base, remote, home });
  const profile = loadProfile(wt.worktree);
  if (!profile) throw codedError('NOT_ADOPTED', `no profile in ${path.join(wt.worktree, '.factory')}: adopt the repo first`);

  // 3. authority: an approved version with the same grants is reused; otherwise a draft of the next version.
  // Only --approve (after the owner's go) makes the draft they were shown a version (D41). An unapproved (older) version
  // is never reused: it needs a new, approved version.
  let authority = loadAuthority(effortDir);
  let draft = loadAuthorityDraft(effortDir);
  let wroteDraft = false;
  let approvedNow = false;
  const lf = (t) => t.replace(/\r\n/g, '\n');
  const reusable = authority?.approved && (opts.grants === undefined || sameGrants(authority.data.grants, opts.grants));
  const nextVersion = (authority?.version || 0) + 1;
  const render = () => renderAuthority(profile.profile, { effort, version: nextVersion, grants: opts.grants, profile_version: profile.version });
  if (opts.approve) {
    // Nothing is written on a refusal, so a retried --approve can't approve an unseen text: only --print writes a
    // draft (the one the owner is shown).
    if (draft) {
      if (draft.data.profile_version !== profile.version) {
        throw codedError('STALE_DRAFT', `${draft.path} was rendered from profile v${draft.data.profile_version}, now v${profile.version}: run with --print and show the owner the new draft`);
      }
      if (lf(render()) !== lf(draft.text)) {
        throw codedError('DRAFT_CHANGED', `the grants given do not render exactly the draft ${draft.path} the owner was shown: `
          + 'run with --print and their grants, show them that draft, then --approve with the same grants');
      }
      approveAuthorityDraft(effortDir, { by: approvedBy, expectText: draft.text });
      authority = loadAuthority(effortDir);
      draft = null;
      approvedNow = true;
    } else if (!reusable) {
      throw codedError(authority?.approved ? 'DRAFT_CHANGED' : 'NO_DRAFT', `no draft ${authorityDraftPath(effortDir, nextVersion)} matches these grants `
        + '(none was shown, or the grants or profile differ): run with --print, show the owner the draft, then --approve with the same grants');
    }
  } else if (opts.grants !== undefined && !reusable) {
    const text = render();
    if (!draft || lf(draft.text) !== lf(text)) {
      writeAuthorityDraft(effortDir, text);
      wroteDraft = true;
      draft = loadAuthorityDraft(effortDir);
    }
  } else if (reusable && draft) {
    rmSync(draft.path, { force: true }); // superseded: the approved version with these grants stands
    draft = null;
  }
  if (!authority && !draft) throw codedError('NO_AUTHORITY', `no authority file in ${effortDir}: pass the owner's grants (--grants or --grants-file)`);
  // The brief names the file the orchestrator will run under: the approved version, or the draft's final path.
  const inForce = draft ? { path: draft.finalPath, data: draft.data } : authority;
  const approved = !draft && !!authority?.approved;

  // 4. brief, parent, state
  const briefPath = path.join(effortDir, 'briefs', `${name}.md`);
  const vars = orchestratorVars({
    name, effort, repoName, repoDir: repo, effortDir, home, worktree: wt.worktree, profile, authority: inForce,
    gate, main: opts.main || 'main', maxParallel: opts.maxParallel || 3, roleSection: roleSectionFor({ effortDir, authority: inForce }),
  });
  writeFileSync(briefPath, renderBrief('orchestrator', vars), 'utf8');
  writeFileSync(path.join(effortDir, 'sessions', `${name}.parent`), 'owner\n', 'utf8');
  if (!existsSync(stateFile)) writeFileSync(stateFile, initialState(name, effort, repoName), 'utf8');
  mkdirSync(path.join(home, 'machine'), { recursive: true });

  const prompt = launchPrompt({ name, effort, repo: repoName, authorityPath: inForce.path, briefPath });
  const args = launchArgs({ name, effortDir, home, prompt });
  // Warnings only (D42, D43).
  const skill = checkInstalledSkill(repo, { factory: opts.factory });
  let gateCheck;
  try { gateCheck = checkGate(repo, { gate, main: opts.main || 'main', remote }); } catch (err) { gateCheck = { ok: true, skipped: `check failed: ${err.message}` }; }
  return {
    repo, repoName, effort, name, home, effortDir, worktree: wt.worktree, branch: wt.branch, profile: profile.path,
    authority: inForce.path, approved, approvedNow, draft: draft ? draft.path : null, wroteDraft,
    grants: inForce.data.grants, brief: briefPath, state: stateFile,
    readme: existsSync(readmeFile) ? readmeFile : null, untrusted: untrustedFolders([repo, effortDir, path.join(home, 'machine')]), args, command: commandLine(args), cwd: repo,
    skill, gateCheck, gateAlert: alertText(gateCheck, { gate }),
  };
}

/**
 * Register the launched orchestrator for the heartbeat hook (D57): name, status dir and id. No cwd: it runs in the
 * main checkout, which the owner's own sessions share, so only its session id identifies it. Never fails the launch.
 */
export async function registerOrchestrator(prep, id) {
  try {
    return await registerHeartbeat({ home: prep.home, name: prep.name, statusDir: path.join(prep.effortDir, 'status'), id, onWarning: (w) => console.error('start-effort: heartbeat WARNING: ' + w) });
  } catch (err) {
    console.error(`start-effort: heartbeat registration failed (${err.message}); the orchestrator runs without heartbeats`);
    return null;
  }
}

/**
 * Refuse (USAGE_HOLD) while a usage-limit hold is active (tools/usage-limit.mjs; D67): a launch would stop at once.
 * --print still works. Returns nothing when there is no active hold.
 */
export function assertNoUsageHold({ home, now = new Date() } = {}) {
  const hold = getHold({ home });
  if (!holdActive(now, { hold })) return;
  const when = hold.resets_at ? `resets at ${hold.resets_at}` : 'reset time unknown (the watchdog clears it when a probe resume works)';
  throw codedError('USAGE_HOLD', `the account hit a usage limit (${hold.kind || 'usage'}; ${when}); every session is stopped until then. `
    + `Start the effort after the reset (--print still works). Hold file: ${path.join(factoryHome(home), 'machine', 'usage-hold.json')}`,
  { resets_at: hold.resets_at ?? null });
}

/** Step 5: launch the prepared orchestrator. Fails closed on trust; records the id in state.md and the heartbeat registry. Resolves to the id. */
export async function launchOrchestrator(prep) {
  assertNoUsageHold({ home: prep.home });
  // Never without an approved authority file (D41): re-checked from disk, not only from prep.
  const current = loadAuthority(prep.effortDir);
  if (!prep.approved || prep.draft || !current?.approved || current.path !== prep.authority || loadAuthorityDraft(prep.effortDir)) {
    throw codedError('NOT_APPROVED', `no approved authority file for this launch (${prep.draft || prep.authority}): show the owner the draft and run with --approve after their go`);
  }
  if (!prep.readme) throw codedError('NO_README', `${path.join(prep.effortDir, 'README.md')} is missing: the effort's goal, scope and items (--readme)`);
  if (prep.untrusted.length) throw codedError('NOT_TRUSTED', trustInstructionsFor(prep.untrusted, prep.home));
  const r = claude(prep.args, { cwd: prep.repo });
  const out = `${r.out}\n${r.err}`;
  if (/not trusted/i.test(out)) throw codedError('NOT_TRUSTED', `claude said:
${out.trim()}
${trustInstructionsFor(untrustedFolders([prep.repo, prep.effortDir, path.join(prep.home, 'machine')]), prep.home)}`);
  const id = launchedId(out);
  if (r.code !== 0 || !id) throw codedError('LAUNCH_FAILED', `launch failed (exit ${r.code}):\n${out}`);
  const st = readFileSync(prep.state, 'utf8');
  writeFileSync(prep.state, st.replace(/^orchestrator_id:.*$/m, `orchestrator_id: ${id}`), 'utf8');
  await registerOrchestrator(prep, id);
  // Right after the launch (D69): a session waiting in a tool or a picker hears nobody; report it, never retry.
  const chk = (prep.checkSession || checkSession)(id, { name: prep.name });
  if (!chk.ok) {
    throw codedError(chk.health === 'blocked' ? 'LAUNCH_BLOCKED' : 'LAUNCH_NOT_ALIVE',
      `orchestrator ${prep.name} (${id}) was launched and recorded, but claude agents --json --all shows it ${chk.health}: ${chk.reason}. Look at it: claude attach ${prep.name}`,
      { id, check: chk });
  }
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
  start-effort.mjs <repo> --effort E [--grants '<json>' | --grants-file F] [--readme F] [--name N] [--approve]
                   [--base B] [--gate gate] [--main main] [--remote origin] [--max-parallel 3] [--home H] [--print]
    Checks the repo is adopted, creates <FACTORY_HOME>\\efforts\\<repo>\\E\\ (README.md from --readme) and the factory
    worktree (factory/E from B, default the gate), renders authority from the owner's grants (role -> categories;
    K, L and M never; reused if unchanged), the orchestrator brief, .parent and state.md, then launches
    claude --bg from the repo's main checkout. --print: everything but the launch; prints the command.
    Authority: a new or changed authority is written as a DRAFT (authority-vN.draft.md); --approve (only after
    the owner's go on that draft, with the same --grants/--grants-file again: they must render exactly that draft)
    makes it the immutable authority-vN.md with approved_by/approved_at. The launch refuses without an approved
    authority. --approved-by owner (default) or owner-direct; nothing else.
    Warns (never refuses) when the repo's installed orchestrate skill differs from this factory's, and ALERTs when
    the gate holds factory/install commits (tools/check-gate.mjs).
    Refuses (USAGE_HOLD) while a usage-limit hold is active (tools/usage-limit.mjs); --print still works.
    Launching starts a real background session (costs money).`;

async function main(argv) {
  const { pos, flags } = parseArgs(argv);
  const str = (k) => (typeof flags[k] === 'string' ? flags[k] : undefined);
  if (!pos[0] || !str('effort')) { console.error(USAGE); return pos.length || Object.keys(flags).length ? 2 : 0; }
  // Before anything is written or approved: no launch during a usage-limit hold (D67). --print still works.
  if (flags.print !== true) assertNoUsageHold({ home: str('home') });
  let grants;
  if (str('grants-file')) grants = JSON.parse(readFileSync(str('grants-file'), 'utf8'));
  else if (str('grants')) grants = JSON.parse(str('grants'));
  const prep = prepareEffort(pos[0], {
    effort: str('effort'), name: str('name'), grants, readme: str('readme'), base: str('base'), gate: str('gate'),
    main: str('main'), remote: str('remote'), home: str('home'), maxParallel: str('max-parallel') ? Number(str('max-parallel')) : undefined,
    approve: flags.approve === true, approvedBy: str('approved-by'),
  });
  const lines = [
    `factory:        ${factoryDir()}`,
    `repo:           ${prep.repo}`,
    `effort folder:  ${prep.effortDir}`,
    `README:         ${prep.readme || 'MISSING (pass --readme <file>)'}`,
    `factory wt:     ${prep.worktree} (${prep.branch})`,
    `profile:        ${prep.profile}`,
    prep.draft
      ? `authority:      DRAFT ${prep.draft} (becomes ${prep.authority} only with --approve, after the owner's go)`
      : `authority:      ${prep.authority}${prep.approvedNow ? ' (approved now)' : prep.approved ? ' (approved)' : ' (NOT approved)'}`,
    `grants:         ${JSON.stringify(prep.grants)}`,
    `brief:          ${prep.brief}`,
    `state:          ${prep.state}`,
    `trusted:        ${prep.untrusted.length ? 'NO: ' + prep.untrusted.join(', ') : 'yes'}`,
    '',
    `launch (from ${prep.cwd}):`,
    `  ${prep.command}`,
  ];
  console.log(lines.join('\n'));
  if (prep.draft) console.log(`\n----- authority draft (show the owner) -----\n${readFileSync(prep.draft, 'utf8').trimEnd()}\n----- end of draft -----`);
  const warn = skillWarning(prep.skill);
  if (warn) console.log(`\n${warn}`);
  if (prep.gateAlert) console.log(`\n${prep.gateAlert}`);
  if (flags.print === true) {
    if (prep.untrusted.length) console.log(trustInstructionsFor(prep.untrusted, prep.home, 'start the effort'));
    return 0;
  }
  const id = await launchOrchestrator(prep);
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
