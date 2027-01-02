// Can this machine do the work? Everything a session or the loop needs here, each with what is wrong and the exact fix (D87). The whole
// list runs as `machines.mjs check`; the loop runs the part that needs no network and starts almost nothing.
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { factoryDir, homeDir, isPrimary, path, print, readConfig, repoTrusted, trustSteps, tryGit } from './lib/common.mjs';
import { loadSetup } from './setup.mjs';
import { UNIT, unitPath } from './autostart.mjs';
import { assertGuard } from './launch.mjs';
import { isTrusted } from './start-effort.mjs';
import { FRESH_MIN, machines } from './machines.mjs';

const WIN = process.platform === 'win32';
const NODE_MIN = 24;

/** The program a PATH finds, as a full path, or null. */
export function findOn(name, searchPath, { windows = WIN } = {}) {
  const ends = windows ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  for (const d of String(searchPath || '').split(windows ? ';' : ':').map((x) => x.replace(/^"|"$/g, '')).filter(Boolean)) {
    for (const e of ends) { const f = path.join(d, name + e); try { if (!statSync(f).isFile()) continue; if (!windows) accessSync(f, constants.X_OK); return f; } catch { /* not here */ } }
  }
  return null;
}
/** Run a found program with the loop's PATH. Arguments are our own fixed words, never anyone's text. */
function runWith(searchPath) {
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH')), PATH: searchPath };
  return (file, args, { cwd } = {}) => {
    const script = WIN && /\.(cmd|bat)$/i.test(file); // node starts these only through a shell
    const r = spawnSync(script ? `"${file}"` : file, args, { cwd, env, encoding: 'utf8', windowsHide: true, shell: script, timeout: 30000 });
    return { ok: !r.error && r.status === 0, out: `${r.stdout || ''}${r.stderr || ''}${r.error?.message || ''}`.trim() };
  };
}
/** PATH as the service file sets it (autostart.mjs writes it), or null. */
export function unitSearchPath(text) { const m = /^Environment="PATH=(.*)"$/m.exec(text || ''); return m && m[1].replace(/%%/g, '%').replace(/\\(["\\])/g, '$1'); }

function loopInstalled(run) {
  if (process.platform === 'linux') return existsSync(unitPath()) && run('systemctl', ['--user', 'is-enabled', UNIT]).ok;
  if (WIN) return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "$t = Get-ScheduledTask -TaskName 'Factory loop' -ErrorAction SilentlyContinue; if ($t -and $t.State -ne 'Disabled') { exit 0 } else { exit 1 }"]).ok;
  return false;
}
function lingers(run) {
  const user = os.userInfo().username; const r = run('loginctl', ['show-user', user, '--property=Linger', '--value']);
  return r.ok ? r.out === 'yes' : existsSync(path.join('/var/lib/systemd/linger', user));
}

/** Programs, repo folders, and word from the primary. `deps` are for tests. */
async function basics(home, { searchPath, find, run, setupOf }) {
  const cfg = readConfig(home); const out = []; const add = (name, ok, why, fix) => out.push({ name, ok, why, fix });
  const onPath = ', then run autostart.mjs install again from a terminal that finds it, so the loop does too';
  const node = find('node', searchPath); const v = node && Number(/v(\d+)/.exec(run(node, ['--version']).out)?.[1]);
  add('node', v >= NODE_MIN, !node ? 'node isn\'t on the PATH the loop uses' : `node is version ${v || 'unknown'}${v >= NODE_MIN ? '' : `, and the factory needs ${NODE_MIN} or newer`}`, `install Node ${NODE_MIN} or newer${onPath}`);
  for (const p of ['git', 'claude']) { const f = find(p, searchPath); add(p, !!f, f ?? `${p} isn't on the PATH the loop uses`, `install ${p === 'git' ? 'git' : 'Claude Code'}${onPath}`); }
  const github = [];
  for (const [name, dir] of Object.entries(cfg.repos)) {
    const there = existsSync(dir) && tryGit(dir, ['rev-parse', '--git-dir']).code === 0;
    add(`repo ${name}`, there, there ? dir : `${dir} isn't a git folder`, `clone ${name} on this machine, then machines.mjs repo ${name} <folder>`);
    if (there) { let s = null; try { s = setupOf(dir); } catch { /* said by the whole check */ } if (s?.platform === 'github') github.push({ name, dir }); }
  }
  let gh = null;
  if (github.length) {
    gh = find('gh', searchPath); add('gh', !!gh, gh ?? `gh isn't on the PATH the loop uses, and ${github.map((r) => r.name).join(', ')} needs it`, `install the GitHub CLI (cli.github.com)${onPath}`);
    if (gh) { const ok = run(gh, ['api', '--help']).out.includes('--slurp'); add('gh version', ok, ok ? 'it has api --slurp' : 'gh is too old: it has no "api --slurp", so PRs can\'t be read', 'update the GitHub CLI to 2.48 or newer. A Linux distribution\'s own package is often older: use the one from cli.github.com'); }
  }
  if (!isPrimary(cfg)) {
    const p = machines(home).find((m) => m.machine === cfg.primary); const ok = !!p && p.silent_minutes <= FRESH_MIN;
    add('primary', ok, p ? `last heard from ${cfg.primary} ${p.silent_minutes} minutes ago` : `nothing from ${cfg.primary} has ever arrived`, `check that the sync program runs here and on ${cfg.primary}, and that ${cfg.primary}'s loop runs. Run the sync program as a service, so it survives logging out and restarting`);
  }
  return { out, gh, github };
}
const depsFor = (searchPath, deps) => ({ searchPath, find: findOn, run: runWith(searchPath), setupOf: (dir) => loadSetup(dir).setup, ...deps });

/** What the loop looks at by itself. */
export const loopChecks = async (home, deps = {}) => (await basics(home, depsFor(process.env.PATH ?? process.env.Path, deps))).out;

/** Everything. */
export async function checkMachine(home, deps = {}) {
  const cfg = readConfig(home); const linux = (deps.platform ?? process.platform) === 'linux';
  const running = deps.running ?? (await import('./tick.mjs')).otherLoop; const loop = running(home);
  // The loop says which PATH it has. Without one running, the service file does; failing that, this terminal's is the best guess.
  const unit = linux && !deps.searchPath && existsSync(unitPath()) ? unitSearchPath(readFileSync(unitPath(), 'utf8')) : null;
  const d = depsFor(deps.searchPath ?? loop?.path ?? unit ?? process.env.PATH ?? process.env.Path, deps); const { out, gh, github } = await basics(home, d);
  const add = (name, ok, why, fix) => out.push({ name, ok: !!ok, why, fix }); const cmd = (t, args) => `node "${path.join(factoryDir(), 'tools', t)}" ${args} --home "${homeDir(home)}"`;
  if (!Object.keys(cfg.repos).length) add('repos', false, 'no repo is registered here', cmd('machines.mjs', 'repo <name> <folder>'));
  if (gh) for (const r of github) { const x = d.run(gh, ['api', 'repos/{owner}/{repo}', '--silent'], { cwd: r.dir }); add(`gh sign-in for ${r.name}`, x.ok, x.ok ? 'GitHub answers' : `GitHub refuses: ${x.out.split('\n')[0]}`, 'gh auth login, with an account that can see this repo. If GH_TOKEN is set for the loop, renew that instead'); }
  for (const [name, dir] of Object.entries(cfg.repos)) {
    if (!out.find((c) => c.name === `repo ${name}`).ok) continue;
    let why = null; try { d.setupOf(dir); } catch (err) { why = err.message; } add(`setup of ${name}`, !why, why ?? 'found', `git fetch in ${dir}. If it was never set up, run the setup-repo skill for it and push`);
    add(`trust for ${name}`, repoTrusted(dir) === true, repoTrusted(dir) ? 'accepted' : 'sessions can\'t be given this repo yet', trustSteps(dir));
  }
  add('trust for the home', isTrusted(homeDir(home)) === true, isTrusted(homeDir(home)) ? 'accepted' : 'no session can start here yet', trustSteps(homeDir(home)));
  let guard = null; try { assertGuard(); } catch (err) { guard = err.message; } add('guard', !guard, guard ?? 'installed', cmd('install.mjs', '--user-guard'));
  const installed = (deps.installed ?? loopInstalled)(d.run);
  add('loop installed', installed, installed ? 'it starts by itself' : 'nothing starts the loop after a restart or a crash', cmd('autostart.mjs', 'install'));
  add('loop running', loop, loop ? `process ${loop.pid}` : 'the loop isn\'t running, so this machine does nothing and nobody hears from it', `${cmd('autostart.mjs', installed ? 'status' : 'install')}${installed ? '   shows its log; install starts it again' : ''}`);
  if (linux) { const on = (deps.lingers ?? lingers)(d.run); add('lingering', on, on ? 'on' : 'the loop stops when you log out and doesn\'t start until you log in', `sudo loginctl enable-linger ${os.userInfo().username}`); }
  if (cfg.share) {
    const f = path.join(cfg.share, 'machines', `.check-${cfg.machine}.tmp`); let why = null; try { writeFileSync(f, 'x'); rmSync(f); } catch (err) { why = err.message; }
    add('shared folder', !why, why ? `can't write in ${cfg.share}: ${why}` : cfg.share, `make sure the sync program has ${cfg.share} here, and that your account may write in it`);
  }
  return out;
}

/** Print it. Returns the exit code. */
export function report(checks, say = print) {
  for (const c of checks) say(`${c.ok ? 'pass' : 'FAIL'}  ${c.name}: ${c.why}${c.ok ? '' : `\n      fix: ${c.fix}`}`);
  const bad = checks.filter((c) => !c.ok).length; say(bad ? `${bad} of ${checks.length} need fixing` : `all ${checks.length} passed: this machine can do the work`);
  return bad ? 1 : 0;
}
