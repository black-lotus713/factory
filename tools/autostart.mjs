#!/usr/bin/env node
// Keep this machine's factory loop (tick.mjs --loop) running, through restarts and crashes (D84).
//   node tools/autostart.mjs install | status | remove [--home H]
// Windows: a scheduled task for the signed-in user (autostart.ps1). Linux: a systemd user service. No admin rights on
// either, except that starting before you sign in on Linux needs "lingering", which some systems let only root turn on.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { cli, codedError, factoryDir, homeDir, parseArgs, path, print, str } from './lib/common.mjs';

export const UNIT = 'factory-loop.service';
export const unitPath = () => path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'systemd', 'user', UNIT);
/** Quote one word for a unit file: % and $ mean something to systemd. */
const q = (s) => { if (/[\n\r]/.test(s)) throw codedError('BAD_PATH', 'a path can\'t hold a line break'); return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`; };

/**
 * KillMode=process matters: claude's background sessions are started from the loop, and by default systemd would kill them
 * all whenever the loop restarts. PATH is recorded because a service doesn't read your shell's startup files.
 */
export function unitText({ node = process.execPath, factory = factoryDir(), home, searchPath = process.env.PATH }) {
  return `# Written by the factory's autostart.mjs. Install again after moving node, the factory, or its home.
[Unit]
Description=Factory loop
StartLimitIntervalSec=0

[Service]
Environment=${q(`PATH=${[path.dirname(node), ...searchPath.split(path.delimiter)].filter((d, i, a) => path.isAbsolute(d) && a.indexOf(d) === i).join(path.delimiter)}`)}
ExecStart=${[node, path.join(factory, 'tools', 'tick.mjs'), '--loop', '--log', '--home', home].map((a) => q(a).replace(/\$/g, '$$$$')).join(' ')}
Restart=always
RestartSec=20
KillMode=process

[Install]
WantedBy=default.target
`;
}

const run = (cmd, ...a) => { const r = spawnSync(cmd, a, { encoding: 'utf8' }); return { ok: !r.error && r.status === 0, out: `${r.stdout || ''}${r.stderr || ''}${r.error?.message || ''}`.trim() }; };
const ctl = (...a) => run('systemctl', '--user', ...a);
const need = (r, what) => { if (!r.ok) throw codedError('SYSTEMD', `${what}: ${r.out}`); return r; };

function linux(action, home) {
  const file = unitPath(); const log = path.join(home, 'machine', 'tick.log');
  if (action === 'install') {
    if (!ctl('show-environment').ok) throw codedError('NO_SYSTEMD', 'this machine has no systemd for your user: run tick.mjs --loop --log from whatever starts programs here');
    for (const p of ['claude', 'git']) if (!run('sh', '-c', `command -v ${p}`).ok) throw codedError('NOT_ON_PATH', `${p} isn't on this terminal's PATH, so the loop wouldn't find it either`);
    mkdirSync(home, { recursive: true }); mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, unitText({ home }));
    need(ctl('daemon-reload'), 'reloading'); need(ctl('enable', UNIT), 'enabling'); need(ctl('restart', UNIT), 'starting');
    const linger = run('loginctl', 'enable-linger');
    print(`Installed and started ${UNIT}. Log: ${log}`);
    print(linger.ok ? 'It starts with the machine, before anyone signs in.' : `It starts when you sign in. To start it with the machine:  sudo loginctl enable-linger ${os.userInfo().username}`);
    return 0;
  }
  if (!existsSync(file)) { print(`Not installed: there is no ${file}`); return action === 'status' ? 1 : 0; }
  if (action === 'remove') {
    need(ctl('disable', '--now', UNIT), 'stopping'); rmSync(file); ctl('daemon-reload');
    print(`Stopped and removed ${UNIT}. Sessions already working keep going.`); return 0;
  }
  const state = ctl('is-active', UNIT); print(`Service: ${state.out}`);
  print(existsSync(log) ? `Last lines of ${log}:\n${readFileSync(log, 'utf8').trimEnd().split('\n').slice(-5).join('\n')}` : `No log yet at ${log}`);
  return state.ok ? 0 : 1;
}

cli(import.meta.url, 'autostart', (argv) => {
  const { pos: [action], flags } = parseArgs(argv); const home = homeDir(str(flags.home));
  if (!['install', 'status', 'remove'].includes(action)) { console.error('usage: autostart.mjs install | status | remove [--home H]'); return 2; }
  if (process.platform === 'win32') {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(factoryDir(), 'tools', 'autostart.ps1'), action, '-FactoryHome', home, '-Node', process.execPath], { stdio: 'inherit' });
    if (r.error) throw codedError('NO_POWERSHELL', r.error.message);
    return r.status ?? 1;
  }
  if (process.platform === 'linux') return linux(action, home);
  throw codedError('NOT_SUPPORTED', `no autostart for ${process.platform} yet: run tick.mjs --loop --log from whatever starts programs here`);
});
