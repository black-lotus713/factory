#!/usr/bin/env node
// Run one heavy command inside a build slot: take the machine's lease, run, always give it back. Plain code.
import { cli, codedError, parseArgs, str } from './lib/common.mjs';
import { spawnSync } from 'node:child_process';
import { request, release } from './leases.mjs';
import { sleep } from './lib/lock.mjs';

export async function withSlot(home, name, fn, { resource = 'heavy', waitMinutes = 60 } = {}) {
  const session = `${name}-${process.pid}`;
  const holder = { session, effort: name, repo: '-', pid: process.pid };
  const until = Date.now() + waitMinutes * 60000;
  let r = await request(home, { resource, holder });
  for (let n = 1; r.status !== 'granted'; n++) {
    if (Date.now() > until) { await release(home, { resource, session }); throw codedError('NO_SLOT', `no ${resource} slot free after ${waitMinutes} minutes`); }
    await sleep(1000);
    // A holder whose process died gives its slot back. Agent holders are judged by the orchestrator, not here.
    if (n % 30 === 0) await reapDead(home);
    r = await request(home, { resource, holder });
  }
  try { return await fn(); } finally { await release(home, { resource, session }); }
}
async function reapDead(home) {
  const { readLedger, revoke, pidAlive } = await import('./leases.mjs');
  for (const [resource, res] of Object.entries((await readLedger(home)).resources)) {
    for (const h of res.holders) if (Number.isInteger(h.pid) && !pidAlive(h.pid)) await revoke(home, { resource, session: h.session, reason: 'its process ended', by: 'slot' });
  }
}

cli(import.meta.url, 'slot', async (argv) => {
  const { flags, rest } = parseArgs(argv);
  if (!rest.length) { console.error('usage: slot.mjs [--resource heavy] [--name N] [--wait minutes] [--home H] -- <command>'); return 2; }
  return withSlot(str(flags.home) || process.env.FACTORY_HOME, str(flags.name) || 'slot', () => {
    const r = spawnSync(rest.length === 1 ? rest[0] : rest.map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(' '), { shell: true, stdio: 'inherit' });
    return r.status ?? 1;
  }, { resource: str(flags.resource) || 'heavy', waitMinutes: Number(str(flags.wait)) || 60 });
});
