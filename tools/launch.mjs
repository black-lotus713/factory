#!/usr/bin/env node
// Launch one item session as plain code: worktrees, brief, authority, registration, then `claude --bg` (D76).
// The session is registered (name, folder, role) BEFORE it starts, so the guard knows it from its first tool call.
import { mkdirSync, writeFileSync } from 'node:fs';
import {
  assertName, atomicWriteJson, cli, codedError, existsSync, factoryDir, git, homeDir, list, now, parseArgs, path, print, readConfig, readFileSync, repoTrusted, sha, str, trustSteps,
} from './lib/common.mjs';
import { branchFor, isClosed, itemDir, loadItem, loadSession, repoOf, sessionsFile } from './item.mjs';
import { exportFactory, loadSetup } from './setup.mjs';
import { loadProfile, renderAuthority, writeAuthorityVersion, loadAuthority } from './profile.mjs';
import { register, userSettingsPath } from './heartbeat.mjs';
import { claude, commandLine, isTrusted, launchedId, PROMPT_OK } from './start-effort.mjs';
import { checkSession } from './agents.mjs';

/** brief, grants key, default model, effort level, trees: write (own branch) | read (detached at the work commit) | none. */
export const ROLES = Object.freeze({
  coordinator: { grants: 'coordinator', model: 'opus', effort: 'medium', trees: 'none' },
  'spec-author': { grants: 'reviewer', model: 'opus', effort: 'high', trees: 'read' },
  'spec-reviewer': { grants: 'reviewer', model: 'opus', effort: 'high', trees: 'read' },
  worker: { grants: 'worker', model: 'opus', effort: 'medium', trees: 'write' },
  reviewer: { grants: 'reviewer', model: 'opus', effort: 'high', trees: 'read' },
  gate: { grants: 'reviewer', model: 'opus', effort: 'medium', trees: 'read' },
  integrator: { grants: 'integrator', model: 'opus', effort: 'medium', trees: 'write' },
  helper: { grants: 'helper', model: 'sonnet', effort: 'low', trees: 'none' },
});
export const READ_ONLY = Object.freeze(['spec-author', 'spec-reviewer', 'reviewer', 'gate', 'coordinator', 'helper', 'orchestrator']);

export const GUARD_RE = /tools[\\/]+guard\.mjs/i;
/** Refuse to launch where the guard hook isn't installed: an unguarded session never starts. */
export function assertGuard(file = userSettingsPath()) {
  let s = null;
  try { s = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { /* none */ }
  const on = (s?.hooks?.PreToolUse || []).some((g) => (g.matcher === '*' || g.matcher === undefined || g.matcher === '') && (g.hooks || []).some((h) => GUARD_RE.test(h.command || '')));
  if (!on) throw codedError('NO_GUARD', `the guard hook isn't in ${file}: install.mjs --user-guard, then launch again`);
}

/** One authority snapshot per repo, rendered from its merged profile and the grants its setup approved. */
export function authorityFor(home, item, r) {
  const { ref, commit, setup } = loadSetup(r.dir, { remote: r.remote });
  const base = path.join(itemDir(home, item.id), 'config', r.name);
  const dir = exportFactory(r.dir, ref, path.join(base, commit.slice(0, 12)));
  const p = loadProfile(dir);
  if (!p) throw codedError('NOT_ADOPTED', `${r.name} has no factory profile on ${ref}: run the setup-repo skill`);
  const cur = loadAuthority(base);
  const same = cur && cur.data.profile_version === p.version && JSON.stringify(cur.data.grants) === JSON.stringify(setup.grants);
  if (!same) {
    writeAuthorityVersion(base, renderAuthority(p.profile, { effort: item.id, version: (cur?.version || 0) + 1, grants: setup.grants,
      profile_version: p.version, approved_by: 'owner', approved_at: new Date(setup.approved_at).toISOString() }));
  }
  return { file: loadAuthority(base).path, dir, setup, profile: p.path };
}

function trees(home, item, name, role, task, repos) {
  const spec = ROLES[role];
  if (spec.trees === 'none') return {};
  const out = {};
  for (const r of repos) {
    const dir = path.join(itemDir(home, item.id), 'trees', name, r.name);
    out[r.name] = dir;
    if (existsSync(dir)) continue;
    mkdirSync(path.dirname(dir), { recursive: true });
    const work = branchFor(item);
    const start = sha(r.dir, `refs/heads/${work}`) || r.base;
    if (spec.trees === 'read') { git(r.dir, ['worktree', 'add', '-q', '--detach', dir, start]); continue; }
    const branch = branchFor(item, task);
    if (sha(r.dir, `refs/heads/${branch}`)) git(r.dir, ['worktree', 'add', '-q', dir, branch]);
    else git(r.dir, ['worktree', 'add', '-q', '--no-track', '-b', branch, dir, start]);
  }
  return out;
}

export function renderItemBrief(role, vars) {
  const dir = path.join(factoryDir(), 'briefs', 'items');
  const text = `${readFileSync(path.join(dir, 'core.md'), 'utf8').trimEnd()}\n\n${readFileSync(path.join(dir, `${role}.md`), 'utf8')}`;
  return text.replace(/\{\{([a-z_]+)\}\}/g, (m, k) => {
    if (!(k in vars)) throw codedError('BRIEF_PLACEHOLDER', `brief ${role}: no value for ${k}`);
    return String(vars[k]);
  });
}

/** Everything but starting it. Returns { session, args, command, cwd }. */
export async function prepare(home, id, { role, name, parent = 'orchestrator', task = 'work', repos, model, instructions = '' } = {}) {
  const spec = ROLES[role];
  if (!spec) throw codedError('BAD_ROLE', `role is one of ${Object.keys(ROLES).join(', ')}`);
  assertName(name, 'session'); assertName(parent, 'parent');
  if (!name.startsWith(`${id}-`)) throw codedError('BAD_NAME', `name sessions after their item: ${id}-<something>`);
  const old = loadSession(home, id, name);
  if (old?.id) throw codedError('EXISTS', `session ${name} was already launched (${old.id}); wake.mjs resumes it`);
  const item = loadItem(home, id);
  const mine = readConfig(home).machine;
  if (item.machine !== mine) throw codedError('OTHER_MACHINE', `${id} runs on ${item.machine}, not ${mine}: remote.mjs start does it there`);
  if (isClosed(item)) throw codedError('CLOSED', `${id} is ${item.state}: nothing starts on it`);
  assertGuard();
  const rs = (repos?.length ? repos : item.repos.map((r) => r.name)).map((n) => repoOf(item, n));
  if (role === 'worker' && rs.length !== 1) throw codedError('ONE_REPO', 'a worker builds in one repo: launch one per repo');
  const dir = itemDir(home, id);
  const auth = Object.fromEntries(rs.map((r) => [r.name, authorityFor(home, item, r)]));
  const wt = trees(home, item, name, role, task, rs);
  const cwd = spec.trees === 'write' && rs.length === 1 ? wt[rs[0].name] : path.join(dir, 'scratch', name);
  mkdirSync(path.join(dir, 'scratch', name), { recursive: true });
  const grants = [...new Set(rs.flatMap((r) => auth[r.name].setup.grants[spec.grants] || []))]
    .filter((c) => rs.every((r) => (auth[r.name].setup.grants[spec.grants] || []).includes(c)));
  const tool = (n) => path.join(factoryDir(), 'tools', n);
  const brief = path.join(dir, 'briefs', `${name}.md`);
  writeFileSync(brief, renderItemBrief(role, {
    session: name, role, parent, item: id, title: item.title, kind: item.kind, item_dir: dir, home: homeDir(home), factory: factoryDir(), tools: path.join(factoryDir(), 'tools'),
    status_dir: path.join(dir, 'status'), scratch: path.join(dir, 'scratch', name), task, categories: grants.join(', ') || 'none', categories_csv: grants.join(','),
    branch: spec.trees === 'write' ? branchFor(item, task) : 'none (read only)', authority: auth[rs[0].name].file, status: `node "${tool('status.mjs')}"`,
    repos: rs.map((r) => {
      const a = auth[r.name];
      return `- **${r.name}**: ${wt[r.name] ? `your copy ${wt[r.name]}` : `repo ${r.dir} (read only)`}; merges into \`${r.target}\`; full tests \`${a.setup.tests.full}\`; `
        + `profile folder ${a.dir}; authority ${a.file}`;
    }).join('\n'), instructions: instructions || 'None beyond this brief.',
  }));
  writeFileSync(path.join(dir, 'sessions', `${name}.parent`), `${parent}\n`);
  const prompt = `You are ${role} ${name} on work item ${id}, parent ${parent}. Read your brief at ${brief} and follow it.`;
  if (!PROMPT_OK.test(prompt)) throw codedError('BAD_PROMPT', `launch prompt has characters a shell could break: ${prompt}`);
  const session = { name, role, parent, item: id, task, repos: rs.map((r) => r.name), trees: wt, cwd, model: model || spec.model, id: null, created: now() };
  atomicWriteJson(sessionsFile(home, id, name), session);
  await register({ home: homeDir(home), name, statusDir: path.join(dir, 'status'), cwd, onWarning: () => {} });
  const args = ['--bg', '--name', name, '--model', session.model, '--effort', spec.effort, '--add-dir', dir, ...rs.filter(() => spec.trees === 'none').map((r) => r.dir), '--permission-mode', 'auto', prompt];
  return { session, args, command: commandLine(args), cwd, brief };
}

export async function launch(home, id, opts) {
  const p = await prepare(home, id, opts);
  if (!opts.untrustedOk && isTrusted(homeDir(home)) !== true) throw codedError('NOT_TRUSTED', `${trustSteps(homeDir(home))}, then launch again`);
  // A session with no copy of its own is given the repos themselves, and Claude Code refuses those the owner hasn't trusted.
  const closed = ROLES[opts.role].trees === 'none' ? p.session.repos.map((n) => repoOf(loadItem(home, id), n).dir).filter((d) => repoTrusted(d) === false) : [];
  if (closed.length) throw codedError('NOT_TRUSTED', `on ${readConfig(home).machine}, ${closed.map(trustSteps).join('; ')}. It starts by itself after that`);
  const r = claude(p.args, { cwd: p.cwd });
  const sid = launchedId(`${r.out}\n${r.err}`);
  if (r.code !== 0 || !sid) throw codedError('LAUNCH_FAILED', `claude --bg failed (exit ${r.code}): ${r.out} ${r.err}`);
  const session = { ...p.session, id: sid, launched: now() };
  atomicWriteJson(sessionsFile(home, id, p.session.name), session);
  await register({ home: homeDir(home), name: session.name, statusDir: path.join(itemDir(home, id), 'status'), cwd: p.cwd, id: sid, onWarning: (w) => { if (!w.includes('does not end in the session name')) console.error(`launch: ${w}`); } });
  const chk = checkSession(sid, { name: session.name });
  if (!chk.ok) throw codedError(chk.health === 'blocked' ? 'LAUNCH_BLOCKED' : 'LAUNCH_NOT_ALIVE', `${session.name} (${sid}): ${chk.reason}`);
  return session;
}

/** Register the attended orchestrator's own session: from then on the guard holds it to orchestrating. */
export async function attend(home) {
  const dir = path.join(homeDir(home), 'orchestrator');
  mkdirSync(path.join(dir, 'status'), { recursive: true });
  await register({ home: homeDir(home), name: 'orchestrator', statusDir: path.join(dir, 'status'), onWarning: () => {} });
  const file = path.join(homeDir(home), 'machine', 'heartbeat-sessions.json');
  const reg = JSON.parse(readFileSync(file, 'utf8'));
  for (const e of reg.entries) if (e.name === 'orchestrator' && e.status_dir === path.join(dir, 'status')) e.cwd = dir;
  atomicWriteJson(file, reg);
  // The skill, with this machine's paths filled in, where a session started in this folder finds it.
  const skill = readFileSync(path.join(factoryDir(), 'skills', 'orchestrator', 'SKILL.md'), 'utf8')
    // Every command names the home, last, where the guard doesn't mind it: without it a tool would use the default home.
    .replace(/`node T\/[^`]+/g, (c) => `${c} --home "<FACTORY_HOME>"`)
    .replaceAll('node T/', `node "${path.join(factoryDir(), 'tools').replace(/\\/g, '/')}/`).replace(/(tools\/[\w-]+\.mjs)(?!")/g, '$1"').replaceAll('<FACTORY_HOME>', homeDir(home).replace(/\\/g, '/'));
  mkdirSync(path.join(dir, '.claude', 'skills', 'orchestrator'), { recursive: true }); mkdirSync(path.join(dir, 'notes'), { recursive: true });
  writeFileSync(path.join(dir, '.claude', 'skills', 'orchestrator', 'SKILL.md'), skill);
  return { name: 'orchestrator', dir };
}


cli(import.meta.url, 'launch', async (argv) => {
  const { pos: [id], flags } = parseArgs(argv);
  const home = str(flags.home);
  if (flags.attend) {
    // Run in one factory's orchestrator folder without --home, it would register in the default home instead.
    const here = path.dirname(process.cwd());
    if (!home && path.basename(process.cwd()) === 'orchestrator' && existsSync(path.join(here, 'machine')) && path.relative(here, homeDir())) throw codedError('WRONG_HOME', `this folder belongs to ${here}, not ${homeDir()}: add --home "${here}"`);
    print(await attend(home)); return 0;
  }
  if (!id || !str(flags.role)) { console.error(`usage: launch.mjs <item> --role R --name <item>-<x> [--parent P] [--repos a,b] [--task T] [--model M] [--tell "<extra instructions>"] [--print] [--home H]\n       launch.mjs --attend    register the attended orchestrator\nroles: ${Object.keys(ROLES).join(', ')}`); return 2; }
  const opts = { role: str(flags.role), name: str(flags.name), parent: str(flags.parent), repos: list(flags.repos), task: str(flags.task), model: str(flags.model), instructions: str(flags.tell) };
  if (flags.print) { const p = await prepare(home, id, opts); print({ command: p.command, cwd: p.cwd, brief: p.brief }); return 0; }
  print(await launch(home, id, opts));
  return 0;
});
