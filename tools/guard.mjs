#!/usr/bin/env node
// The guard: a PreToolUse hook on every factory session (install.mjs --user-guard). It blocks direct pushes, publishing,
// production access, and changes to the factory's own rules, and holds each role to its job. It ships with the
// factory and is never generated or configured away; a repo's setup can only add patterns (D80).
//
// A session the factory launched is known by its id or folder (the heartbeat registry). The owner's own sessions are
// not in it and are never touched. For a known session every doubt, and any error in here, blocks.
//
// It reads commands, it doesn't sandbox them: a program a session wrote could still act. Branch protection on the
// platform and tokens without production rights are the other half.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { factoryDir, globMatch, homeDir, path, readJson } from './lib/common.mjs';
import { pathToFileURL } from 'node:url';
import { readRegistry, resolveSession } from './heartbeat.mjs';

const G = String.raw`\bgit(?:\.exe)?(?:\s+(?:-[cC]\s+\S+|--(?:git-dir|work-tree|namespace)\s+\S+|-\S+))*\s+`;
// Where a program name counts as the program being run, not a word in a path or a search.
const AT = String.raw`(?:^|[;&|(\n{]\s*|\b(?:sudo|env|xargs|exec|nohup|time|then|do|else|-c|start|call)\s+|\b\w+=\S*\s+)(?:\S*\/)?`;
const RULES = [
  [new RegExp(`${G}(push|send-pack)\\b`, 'i'), 'direct pushes are blocked: act.mjs push checks and pushes your branch'],
  [new RegExp(`${G}(config\\s+(?!--get|--list|-l\\b)|remote\\s+(add|set-url|remove|rename)|update-ref|filter-branch|reflog\\s+(expire|delete)|gc\\b[^;&|]*--prune)`, 'i'), 'changing git\'s configuration or history records is blocked'],
  [new RegExp(`${G}fetch\\b[^;&|\\n]*\\s\\S*:\\S*refs?/|${G}(fetch|pull)\\b[^;&|\\n]*\\s\\+?[\\w./-]+:[\\w./-]+`, 'i'), 'fetching into another branch is blocked: a plain git fetch origin is fine'],
  [new RegExp(`${G}(reset\\s+--hard|clean\\s+-\\S*f|branch\\s+-D|worktree\\s+remove|stash\\s+(drop|clear))`, 'i'), 'this can destroy work that exists only here: cleanup.mjs checks first'],
  [/\bgh(?:\.exe)?\s+(pr\s+(create|merge|ready|close|reopen|edit|comment|review)|issue\s+(create|close|reopen|edit|comment|delete|transfer)|release\s+(create|delete|edit|upload)|workflow\s+(run|enable|disable)|run\s+(rerun|cancel|delete)|repo\s+(create|delete|edit|rename|archive|sync)|secret|variable|auth|ruleset|alias|extension|cache\s+delete|label\s+(create|edit|delete))\b/i, 'changes on the platform go through act.mjs'],
  [/\bgh(?:\.exe)?\s+api\b(?=.*(\s-X\s*(?!GET\b)\w|--method[\s=]+(?!GET\b)\w|\s(-f|-F|--field|--raw-field|--input)\b|\bgraphql\b.*mutation))/i, 'changes on the platform go through act.mjs'],
  [/\baz(?:\.cmd|\.exe)?\s+(?!.*\b(show|list|query)\b)(repos|boards|pipelines|artifacts|devops)\b/i, 'changes on the platform go through act.mjs'],
  [/\b(npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:\S+\s+)*?(publish|unpublish|deprecate|dist-tag|owner|login|adduser|token)\b/i, 'publishing is blocked: preview.mjs publishes pre-releases'],
  [/\b(dotnet\s+nuget\s+(push|delete)|nuget(?:\.exe)?\s+(push|delete)|twine\s+upload|cargo\s+publish|gem\s+push|mvn\s+(?:\S+\s+)*deploy|gradlew?\s+(?:\S+\s+)*publish|docker\s+(push|login)|podman\s+push|helm\s+(push|install|upgrade|uninstall))\b/i, 'publishing is blocked'],
  [new RegExp(`${AT}(kubectl|terraform\\s+(apply|destroy|import|state)|pulumi\\s+(up|destroy)|az\\s+(webapp|functionapp|containerapp|deployment|keyvault|sql|storage|aks|vm|login)|gcloud|aws|flyctl|fly\\s+deploy|vercel|netlify|wrangler|heroku|railway|ansible-playbook|ssh|scp|sftp|rsync|psexec|Enter-PSSession|Invoke-Command)(?:\\.exe|\\.cmd)?(?=\\s|$)(?!\\s*(--version|--help))`, 'i'), 'production and remote systems are out of reach for sessions'],
  [/\b(schtasks|(Register|Unregister|Set|Start|Stop|Enable|Disable)-ScheduledTask|autostart\.(ps1|mjs)|crontab|systemctl|loginctl)\b/i, 'what this machine runs by itself is the owner\'s to change'],
  [/--no-verify\b|\bcore\.hooksPath\b|--dangerously|\bbypassPermissions\b/i, 'skipping checks is blocked'],
  [new RegExp(`${AT}claude(?:\\.cmd|\\.exe)?(?=\\s|$)(?!\\s+(--version|agents)\\b)`, 'i'), 'sessions are started and resumed by launch.mjs and wake.mjs'],
];
/** Tools whose use only the orchestrator (speaking for the owner), or also a coordinator, may make. */
const OWNER_CMDS = [/\bapprovals\.mjs["']?\s+(add|remove)/i, /\bgates\.mjs["']?\s+owner-ok/i, /\bsetup\.mjs["']?\s+approve-adapter/i, /\bmachines\.mjs["']?\s+(share|join|publish|update|move|repo)/i, /\binstall\.mjs/i, /\bremote\.mjs/i, /\bitem\.mjs["']?\s+(create|state|repo)/i, /\b(adopt|growth|factory-commit|start-effort|dry-run)\.mjs/i];
const PARENT_CMDS = [/\blaunch\.mjs/i, /\bwake\.mjs/i];
const RECORDS = /\b(gates|actions|assignments?|approvals|adapters|item|config|heartbeat-sessions|leases)\.jsonl?\b|authority-v\d+|(^|[\s\"'=\\/])\.factory([\\/]|\s|$)|[\\/]?\.claude[\\/](settings|skills|hooks|rules)/i;
const WRITES = /(^|[^0-9&>-])>{1,2}(?![&])|\b(tee|rm|mv|cp|ln|del|erase|move|copy|ren|sed\s+(?:\S+\s+)*-i|truncate|dd|touch|chmod|Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Move-Item|Copy-Item|Rename-Item|python3?|perl|ruby|node\s+(-e|--eval|-p))\b/i;
const BY = /\b(gates|act|proof|preview)\.mjs\b/i;
const EDIT = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const MCP_WRITE = /^mcp__.*__.*(create|update|delete|remove|merge|push|publish|deploy|send|write|edit|add|execute|run|approve|close|move|set|post|upload|trigger)/i;

const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
function real(p) {
  let cur = path.resolve(p); const tail = [];
  while (!existsSync(cur)) { const up = path.dirname(cur); if (up === cur) return path.resolve(p); tail.unshift(path.basename(cur)); cur = up; }
  return path.join(realpathSync(cur), ...tail);
}
/** Does the text name this folder, or anything in it? */
const hasPath = (text, dir) => text.split(dir).slice(1).some((after) => /^([/\s"';|&)]|$)/.test(after));
const inside = (p, dir) => { const a = fold(real(p)); const b = fold(real(dir)); return a === b || a.startsWith(b + path.sep); };

/** { kind: 'item'|'orchestrator'|'other', name, role, session, item, home } for a hook input, or null when unknown. */
export function identify(input, home) {
  const h = homeDir(home);
  const who = resolveSession(input, { home: h, env: {} });
  if (!who) return null;
  const dir = path.dirname(who.statusDir);
  if (who.name === 'orchestrator' && fold(dir) === fold(path.join(h, 'orchestrator'))) return { kind: 'orchestrator', name: who.name, role: 'orchestrator', dir, home: h };
  if (fold(path.dirname(dir)) !== fold(path.join(h, 'items'))) return { kind: 'other', name: who.name };
  const session = readJson(path.join(dir, 'sessions', `${who.name}.json`), null);
  if (!session) throw new Error(`no session record for ${who.name}`);
  const item = readJson(path.join(dir, 'item.json'), null);
  return { kind: 'item', name: who.name, role: session.role, session, item, dir, home: h };
}

/**
 * Is this one plain `node .../tools/x.mjs` call, whose arguments the shell passes on without running any of it? Then words and
 * signs inside quoted values are text. Anything the shell would act on (chaining, a redirect, a substitution), and
 * anything read differently than expected, makes it not plain. Bash and PowerShell end a quote in different places, so each is
 * read by its own rules; with the shell unknown, it must be plain in both.
 */
export function plainToolCall(command, shell) {
  const shells = { Bash: ['bash'], PowerShell: ['ps'] }[shell] || ['bash', 'ps'];
  return shells.every((s) => { const w = plainWords(String(command).trim(), s === 'ps'); return w !== null && w[0] === 'node' && /[\\/]tools[\\/][\w-]+\.mjs$/i.test(w[1] || ''); });
}
/** The command's words, or null when it is more than one plain command. */
function plainWords(text, ps) {
  const words = []; let cur = null; let quote = null;
  // PowerShell takes typographic quotes for quotes, and has its own ways to stop reading them.
  if (ps && /[\u2018-\u201f]|(^|\s)--%/.test(text)) return null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]; const next = text[i + 1] ?? '';
    if (quote === "'") { if (c === "'") quote = null; else cur += c; continue; }
    if (ps && c === '`' && !quote && /^\r?\n/.test(text.slice(i + 1, i + 3))) { if (cur !== null) words.push(cur); cur = null; i += next === '\r' ? 2 : 1; continue; } // a carried-on line
    // Substitution works inside double quotes too. A plain $name is only ever text.
    if (c === '`' || (c === '$' && /[({['"]/.test(next) && !(quote && /['"]/.test(next)))) return null;
    if (c === '\\' && !ps) { if (next === '\r' || !next) return null; if (next !== '\n') cur = (cur ?? '') + (quote && !/["\\$`]/.test(next) ? `\\${next}` : next); i++; continue; }
    if (quote) { if (c === '"') quote = null; else cur += c; continue; }
    if (c === '"' || c === "'") { quote = c; cur ??= ''; continue; }
    if (/[;|&<>(){}\r\n]/.test(c) || (c === '#' && (ps || cur === null)) || (c === '@' && /["']/.test(next))) return null;
    if (/\s/.test(c)) { if (cur !== null) words.push(cur); cur = null; continue; }
    cur = (cur ?? '') + c;
  }
  if (quote) return null;
  if (cur !== null) words.push(cur);
  return words;
}

/** Why this command is blocked, or null. `shell` is the tool that runs it: Bash or PowerShell. */
export function checkCommand(command, me, { deny = [], home, shell } = {}) {
  const text = String(command).replace(/[\\`]\r?\n/g, ' ');
  // Quotes and escapes inside a word (g"i"t, pu\sh) mustn't hide it.
  const bare = text.replace(/["'^]/g, '').replace(/\\/g, '/');
  const forms = [text, bare, text.replace(/["'^\\]/g, '')];
  for (const [re, why] of RULES) if (forms.some((f) => re.test(f))) return why;
  for (const p of deny) if (new RegExp(p, 'i').test(text)) return `this repo's setup blocks it (${p})`;
  if (me.role !== 'orchestrator' && OWNER_CMDS.some((re) => re.test(bare))) return 'only the orchestrator does this, on the owner\'s word';
  if (!['orchestrator', 'coordinator'].includes(me.role) && PARENT_CMDS.some((re) => re.test(bare))) return 'only the orchestrator and coordinators start sessions';
  if (me.role === 'orchestrator' && /\b(act|proof|preview)\.mjs\b/i.test(bare)) return 'the orchestrator only orchestrates: a helper or the item\'s sessions do this';
  if (/\bact\.mjs\s+(merge|release)\b/i.test(bare)) return 'no session merges or releases: plain code (tick.mjs) does, once the item is ready';
  if (BY.test(bare)) {
    const names = [...bare.matchAll(/--by[\s=]+([^\s;|&)]+)/gi)].map((m) => m[1]);
    if (names.some((n) => n !== me.name)) return `you are ${me.name}: act and sign only as yourself`;
    if (/\bgates\.mjs\s+(request|review|decide)|\b(act|proof|preview)\.mjs\s+\S/i.test(bare) && !names.length) return `sign as yourself: --by ${me.name}`;
  }
  // The records and the factory's own files change only through its tools.
  const touchesFactory = home && [home, factoryDir()].some((d) => { const f = (s) => fold(s.replace(/\\/g, '/')); return hasPath(f(text), f(d)); });
  if (WRITES.test(text) && (RECORDS.test(text) || touchesFactory)) {
    const own = [path.join(me.dir, 'scratch', me.name), path.join(me.dir, 'notes'), ...Object.values(me.session?.trees || {})].map((d) => fold(d.replace(/\\/g, '/')));
    const rest = own.reduce((s, d) => s.split(d).join('~own~'), fold(text.replace(/\\/g, '/')));
    const still = [me.home, factoryDir()].some((d) => hasPath(rest, fold(d.replace(/\\/g, '/')))) || RECORDS.test(rest);
    if (still && !plainToolCall(command, shell)) return 'the factory\'s records and rules change only through its tools';
  }
  return null;
}

/** Why this file may not be written by this session, or null. */
export function checkWrite(file, me, { protectedGlobs = [] } = {}) {
  if (!file) return 'no file named';
  if (me.role === 'orchestrator') return inside(file, path.join(me.dir, 'notes')) ? null : `the orchestrator only orchestrates: it writes nothing but its own notes in ${path.join(me.dir, 'notes')}`;
  if (inside(file, path.join(me.dir, 'scratch', me.name))) return null;
  const doc = { 'spec-author': ['spec.md'], worker: ['plan.md'], coordinator: ['README.md'] }[me.role] || [];
  if (doc.some((d) => fold(real(file)) === fold(real(path.join(me.dir, d))))) return null;
  if (!['worker', 'integrator'].includes(me.role)) return `${me.role} sessions are read only: write in ${path.join(me.dir, 'scratch', me.name)}`;
  for (const tree of Object.values(me.session.trees || {})) {
    if (!inside(file, tree)) continue;
    const rel = path.relative(real(tree), real(file)).split(path.sep).join('/');
    if (/^\.git(\/|$)/.test(rel)) return 'git\'s own files are blocked';
    const hit = protectedGlobs.find((g) => globMatch(g, rel));
    return hit ? `only the owner changes ${rel} (${hit})` : null;
  }
  return 'outside your own copy of the repo';
}

export async function judge(input, { home } = {}) {
  const h = homeDir(home);
  let me;
  try { me = identify(input, h); } catch (err) { return { block: true, why: `the guard can't tell which session this is (${err.message})` }; }
  if (!me) {
    const cwd = typeof input.cwd === 'string' ? input.cwd : '';
    // A folder of the factory's with no registered session: never let it through unguarded.
    if (cwd && ['items', 'orchestrator'].some((d) => inside(cwd, path.join(h, d)))) return { block: true, why: 'this session runs in the factory\'s folders but isn\'t registered' };
    return { block: false };
  }
  if (me.kind === 'other') return { block: false };
  const t = input.tool_name; const a = input.tool_input || {};
  if (MCP_WRITE.test(t || '')) return { block: true, why: 'changes in connected apps are made by the owner or through act.mjs' };
  if (EDIT.has(t)) {
    let globs = [];
    if (me.item && ['worker', 'integrator'].includes(me.role)) {
      const { loadSetup } = await import('./setup.mjs');
      const target = String(a.file_path || a.notebook_path || '');
      const name = Object.entries(me.session.trees || {}).find(([, d]) => target && inside(path.resolve(input.cwd || '.', target), d))?.[0];
      const r = me.item.repos.find((x) => x.name === name);
      if (r) globs = loadSetup(r.dir).setup.protected;
    }
    const why = checkWrite(a.file_path || a.notebook_path ? path.resolve(input.cwd || '.', a.file_path || a.notebook_path) : '', me, { protectedGlobs: globs });
    return why ? { block: true, why } : { block: false };
  }
  if (typeof a.command === 'string') {
    let deny = [];
    if (me.item) {
      const { loadSetup } = await import('./setup.mjs');
      deny = me.item.repos.flatMap((r) => loadSetup(r.dir).setup.guard.deny);
    }
    const why = checkCommand(a.command, me, { deny, home: h, shell: t });
    return why ? { block: true, why } : { block: false };
  }
  return { block: false };
}

function readStdin() { try { return readFileSync(0, 'utf8'); } catch { return ''; } }
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const i = process.argv.indexOf('--home');
  const home = i > 0 ? process.argv[i + 1] : undefined;
  let r;
  try { r = await judge(JSON.parse(readStdin()), { home }); } catch (err) {
    // Unknown trouble: block only where factory sessions exist at all, so a broken factory never stops the owner's own work.
    r = readRegistry(home).entries.length ? { block: true, why: `the guard failed (${err.message})` } : { block: false };
  }
  if (r.block) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `Factory guard: ${r.why}` } }));
}
