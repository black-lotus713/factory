#!/usr/bin/env node
// The swarm at a glance: every machine, item, session, and PR, and what waits for the owner. One local page built from
// the files, no server and no model. Tick rewrites it; the page reloads itself.
import { existsSync, readdirSync } from 'node:fs';
import { atomicWriteJson, cli, homeDir, now, parseArgs, path, print, readConfig, readJson, readJsonl, str } from './lib/common.mjs';
import { atomicWrite } from './lib/fsutil.mjs';
import { DONE, itemsDir } from './item.mjs';
import { machines, mirrorOf } from './machines.mjs';
import { lasted, openTroubles } from './troubles.mjs';
import { allNews, unread } from './news.mjs';

const soft = (f, d) => { try { return readJson(f, d); } catch { return d; } };
function readItem(dir) {
  const item = soft(path.join(dir, 'item.json'), null); if (!item) return null;
  const st = path.join(dir, 'status');
  const status = Object.fromEntries((existsSync(st) ? readdirSync(st) : []).filter((f) => f.endsWith('.json') && !f.includes('.heartbeat.')).map((f) => [f.slice(0, -5), soft(path.join(st, f), null)]));
  const ss = path.join(dir, 'sessions');
  const sessions = (existsSync(ss) ? readdirSync(ss) : []).filter((f) => f.endsWith('.json')).map((f) => soft(path.join(ss, f), null)).filter(Boolean)
    .map((s) => ({ name: s.name, role: s.role, model: s.model, repos: s.repos, state: status[s.name]?.state ?? (s.id ? 'starting' : 'not started'), doing: status[s.name]?.next_step || status[s.name]?.last_action || '', updated: status[s.name]?.updated ?? s.created, needs: (status[s.name]?.needs || []).length }));
  let acts = []; try { acts = readJsonl(path.join(dir, 'actions.jsonl')); } catch { /* half-synced */ }
  const looks = soft(path.join(dir, 'prs.json'), {});
  const prs = [...new Map(acts.filter((a) => a.action === 'pr-open').map((a) => [a.repo, a])).values()].map((a) => ({ repo: a.repo, pr: a.pr, url: a.url, ...(looks[a.pr + a.repo] || {}) }));
  return { id: item.id, title: item.title, kind: item.kind, state: item.state, machine: item.machine, epoch: item.epoch, repos: item.repos.map((r) => r.name), merged: acts.filter((a) => a.action === 'merge').map((a) => a.repo), sessions, prs, answered: soft2(path.join(dir, 'gates.jsonl')).filter((g) => g.type === 'owner').map((g) => ({ what: g.what, at: g.at })) };
}
function soft2(f) { try { return readJsonl(f); } catch { return []; } }
/** A question for the owner stays up until it is answered, however often it was read. Other news goes once read. */
function waiting(home, items) {
  const fresh = new Set(unread(home).news.map((n) => n.at + n.text)); const latest = new Map();
  for (const n of allNews(home).filter((x) => x.needs_you)) {
    const it = items.find((i) => i.id === n.item);
    if (['spec', 'ship', 'release'].includes(n.kind)) {
      if (it && !DONE.includes(it.state) && !it.answered.some((a) => a.at > n.at && a.what.split(':')[0] === n.kind)) latest.set(`${n.kind}:${n.item}`, n);
    } else if (fresh.has(n.at + n.text)) latest.set(n.at + n.text, n);
  }
  return [...latest.values()];
}
/** Everything known, from this machine's files and the other machines' mirrors. */
export function snapshot(home) {
  const cfg = readConfig(home); const items = [];
  const root = itemsDir(home);
  for (const d of existsSync(root) ? readdirSync(root) : []) {
    if (d.includes('.before-e')) continue;
    let dir = path.join(root, d); const it = soft(path.join(dir, 'item.json'), null); if (!it) continue;
    dir = mirrorOf(home, d)?.dir ?? dir;
    const x = readItem(dir); if (x) items.push(x);
  }
  const ms = machines(home); const leases = soft(path.join(homeDir(home), 'machine', 'leases.json'), { resources: {} }).resources;
  const troubles = [...openTroubles(home).map((t) => ({ ...t, machine: cfg.machine })), ...ms.filter((m) => m.machine !== cfg.machine).flatMap((m) => (m.troubles || []).map((t) => ({ ...t, machine: m.machine })))]
    .map(({ machine, item, text, since }) => ({ machine, item, text, since }));
  return { at: now(), machine: cfg.machine, troubles, machines: ms, items: items.sort((a, b) => DONE.includes(a.state) - DONE.includes(b.state) || a.id.localeCompare(b.id)),
    slots: Object.entries(leases).filter(([, r]) => r.holders.length || r.queue.length || r.kind === 'counted').map(([id, r]) => ({ id, used: r.holders.length, slots: r.slots, waiting: r.queue.length })), needs_you: waiting(home, items) };
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const link = (u, t) => (/^https?:\/\//.test(u || '') ? `<a href="${esc(u)}">${t}</a>` : t);
const WAITS = ['waiting_decision', 'held_for_owner', 'blocked_env', 'failed', 'escalated']; const RESTS = ['done', 'stopped_handoff', 'ready_for_integration', 'not started'];
const tone = (s) => (WAITS.includes(s) ? 'wait' : RESTS.includes(s) ? 'rest' : 'work');
export function render(s) {
  const open = s.items.filter((i) => !DONE.includes(i.state)); const sessions = open.flatMap((i) => i.sessions);
  const working = sessions.filter((x) => tone(x.state) === 'work').length;
  const card = (i) => `<article><h3>${esc(i.title)}</h3><p class="dim">${esc(i.id)} · ${esc(i.kind)} · ${esc(i.state)} · on ${esc(i.machine)}</p>
<div class="repos">${i.repos.map((r) => { const p = i.prs.find((x) => x.repo === r); const st = i.merged.includes(r) ? 'merged' : p ? `${link(p.url, `PR ${esc(p.pr)}`)}${p.draft ? ' draft' : ''}${p.mergeable === false ? ', conflicts' : ''}${Object.values(p.checks || {}).some((c) => c.startsWith('fail')) ? ', build failed' : ''}` : 'no PR yet'; return `<span class="repo ${i.merged.includes(r) ? 'done' : ''}"><b>${esc(r)}</b> ${st}</span>`; }).join('<span class="arrow" aria-hidden="true">→</span>')}</div>
${i.sessions.length ? `<ul>${i.sessions.map((x) => `<li class="${tone(x.state)}"><b>${esc(x.name.slice(i.id.length + 1) || x.name)}</b><span>${esc(x.state.replace(/_/g, ' '))}</span><span class="dim">${esc(x.doing).slice(0, 110)}</span></li>`).join('')}</ul>` : '<p class="dim">No sessions yet.</p>'}</article>`;
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="refresh" content="20"><title>Factory swarm</title><style>
:root{color-scheme:light dark;--bg:#f4f5f2;--card:#fff;--ink:#1d2421;--dim:#5b6661;--line:#d5dad6;--work:#1f7a55;--wait:#b3500b;--rest:#7c8782}
@media(prefers-color-scheme:dark){:root{--bg:#151a18;--card:#1e2522;--ink:#e6ebe8;--dim:#9ba7a1;--line:#33403a;--work:#5cc596;--wait:#f0a060;--rest:#8a958f}}
body{margin:0;padding:24px;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,sans-serif;max-width:1280px;margin-inline:auto}h1{font-size:22px;margin:0}h2{font-size:16px;margin:28px 0 10px}h3{font-size:16px;margin:0}p{margin:4px 0}a{color:inherit}.dim{color:var(--dim);font-size:13px}
.needs{border:2px solid var(--wait);padding:12px 16px;margin-top:18px;background:var(--card)}.needs li{margin:4px 0}.row{display:flex;gap:12px;flex-wrap:wrap}.box,article{background:var(--card);border:1px solid var(--line);padding:14px 16px}.box{min-width:190px}.box.silent{border-color:var(--wait)}
.items{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,430px),1fr));gap:14px}.repos{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:10px 0}.repo{border:1px solid var(--line);padding:3px 9px;font-size:13px}.repo.done{border-color:var(--work)}.arrow{color:var(--dim)}
ul{list-style:none;padding:0;margin:0}article li{display:grid;grid-template-columns:minmax(90px,auto) 130px 1fr;gap:10px;padding:5px 0 5px 10px;border-left:4px solid var(--rest);margin-top:4px;overflow-wrap:anywhere}li.work{border-color:var(--work)}li.wait{border-color:var(--wait)}.meter{height:8px;background:var(--line);margin-top:6px}.meter i{display:block;height:100%;background:var(--work)}</style>
<h1>Factory swarm</h1><p class="dim">${open.length} open items, ${working} of ${sessions.length} sessions working. Written ${esc(s.at)}.</p>
${s.needs_you.length ? `<section class="needs"><b>Needs you</b><ul>${s.needs_you.map((n) => `<li>${n.item ? `<b>${esc(n.item)}</b>: ` : ''}${esc(n.text)}</li>`).join('')}</ul></section>` : ''}
${s.troubles.length ? `<section class="needs"><b>Failing now</b><ul>${s.troubles.map((t) => `<li>${t.item ? `<b>${esc(t.item)}</b>: ` : ''}${esc(t.text)} <span class="dim">(${esc(t.machine)}, for ${lasted((Date.parse(s.at) - Date.parse(t.since)) / 60000)})</span></li>`).join('')}</ul></section>` : ''}
<h2>Machines</h2><div class="row">${s.machines.map((m) => `<div class="box ${m.silent_minutes > 15 ? 'silent' : ''}"><b>${esc(m.machine)}</b>${m.primary ? ' (primary)' : ''}<p class="dim">${m.silent_minutes > 15 ? `silent for ${m.silent_minutes} min` : 'connected'} · ${(m.items || []).length} ${(m.items || []).length === 1 ? 'item' : 'items'}</p></div>`).join('')}
${s.slots.map((x) => `<div class="box"><b>${esc(x.id)} slots</b><p class="dim">${x.used} of ${x.slots} in use, ${x.waiting} waiting</p><div class="meter"><i style="width:${Math.min(100, Math.round(100 * x.used / (x.slots || 1)))}%"></i></div></div>`).join('')}</div>
<h2>In flight</h2>${open.length ? `<div class="items">${open.map(card).join('')}</div>` : '<p class="dim">Nothing in flight.</p>'}
${s.items.length > open.length ? `<h2>Finished</h2><p>${s.items.filter((i) => DONE.includes(i.state)).map((i) => `${esc(i.title)} <span class="dim">(${esc(i.state)})</span>`).join('<br>')}</p>` : ''}</html>`;
}
export function writeSwarm(home) { const s = snapshot(home); const f = path.join(homeDir(home), 'swarm.html'); atomicWrite(f, render(s)); atomicWriteJson(path.join(homeDir(home), 'swarm.json'), s); return f; }
cli(import.meta.url, 'swarm', (argv) => { print(writeSwarm(str(parseArgs(argv).flags.home))); return 0; });
