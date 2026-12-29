#!/usr/bin/env node
// Headless browser checks of the app under test, on loopback only (D73: the default A binding
// `browser-test 127.0.0.1` / `browser-test localhost`). Zero deps in the factory.
//
// browserCheck({ url, repo, out, session, script, expectText, width, height, timeoutMs, browser })
//   1. The URL must be http(s)://127.0.0.1, localhost or [::1] (any port); anything else is refused (NOT_LOOPBACK).
//   2. The output folder must be outside git: inside a git worktree it is refused (OUT_IN_GIT) unless git says the
//      screenshot path is ignored (`git check-ignore`). Default: <effort dir>\artifacts\<session>\.
//   3. Strategy:
//      - playwright: `playwright` or `playwright-core` resolvable from the target repo (--repo; its own deps, never
//        installed here) drives an installed browser by channel (`msedge` or `chrome`: no browser download;
//        PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 is set for the run). A route handler aborts every request whose host is
//        not 127.0.0.1, localhost or ::1, and the browser also gets the proxy block below. Optional --script
//        <file.mjs> whose default export (or `check`) is `async (page, { url, log }) => checks`.
//      - binary: no Playwright in the repo => the installed Edge or Chrome binary, headless, for a screenshot and
//        the rendered DOM (for --expect-text). --script needs Playwright and is refused here.
//   Off-host block (both strategies): `--proxy-server=http://127.0.0.1:<dead port>` with
//   `--proxy-bypass-list=127.0.0.1;localhost;[::1]` (every non-loopback request goes to a proxy that refuses the
//   connection, IP literals included), plus `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE
//   localhost` (no DNS for other names) and WebRTC limited to proxied UDP (none). A fresh temporary profile, no
//   background networking; the profile folder is removed afterwards.
// Never installs or downloads anything. Prints the screenshot path, the host and port checked, and a PASS/FAIL
// summary. Each screenshot gets a JSON sidecar next to it (<name>.png.json: url, host, port, time, mode, checks,
// pass; D74), so every artifact records which app (port) it shows. Artifacts are cleaned up with effort archiving.
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { globMatch } from './lib/common.mjs';

export const LOOPBACK_HOSTS = Object.freeze(['127.0.0.1', 'localhost', '[::1]', '::1']);

function codedError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code }, extra);
}

/** Is this URL hostname loopback (127.0.0.1, localhost, ::1)? */
export function isLoopbackHost(hostname) {
  return LOOPBACK_HOSTS.includes(String(hostname ?? '').toLowerCase());
}

/** Parse and check a URL: http(s) on 127.0.0.1, localhost or [::1] only. Returns the URL object; throws NOT_LOOPBACK. */
export function assertLoopbackUrl(raw) {
  let u;
  try {
    u = new URL(String(raw));
  } catch {
    throw codedError('NOT_LOOPBACK', `not a URL: ${JSON.stringify(raw)}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw codedError('NOT_LOOPBACK', `only http(s) is allowed, got ${u.protocol}`);
  if (!isLoopbackHost(u.hostname)) {
    throw codedError('NOT_LOOPBACK', `only the own app on loopback (127.0.0.1, localhost, [::1]) may be checked, got host ${u.hostname}`);
  }
  return u;
}

// ---------- output path ----------

function nearestExisting(p) {
  let cur = path.resolve(p);
  while (!existsSync(cur)) {
    const up = path.dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
  return statSync(cur).isDirectory() ? cur : path.dirname(cur);
}

function git(cwd, args) {
  return spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
}

/**
 * Check a file path that will be written: outside any git worktree, or inside one only where git ignores it.
 * Returns { ok, worktree, ignored }; throws OUT_IN_GIT otherwise. Run before anything is created.
 */
export function checkOutPath(file) {
  const abs = path.resolve(file);
  const base = nearestExisting(abs);
  if (!base) return { ok: true, worktree: null, ignored: false };
  const inGitDir = git(base, ['rev-parse', '--is-inside-git-dir']);
  if (inGitDir.status === 0 && inGitDir.stdout.trim() === 'true') throw codedError('OUT_IN_GIT', `${abs} is inside a git directory`);
  const top = git(base, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0) return { ok: true, worktree: null, ignored: false }; // not in a git worktree
  const worktree = path.resolve(top.stdout.trim());
  const rel = path.relative(worktree, abs).split(path.sep).join('/');
  // A path inside .git itself is never a place for artifacts.
  if (rel === '.git' || rel.startsWith('.git/')) throw codedError('OUT_IN_GIT', `${abs} is inside ${worktree}\\.git`);
  const ci = git(worktree, ['check-ignore', '-q', '--', rel]);
  if (ci.status === 0) return { ok: true, worktree, ignored: true };
  throw codedError('OUT_IN_GIT', `${abs} is inside the git worktree ${worktree} and not ignored: screenshots never go into git. `
    + 'Use the effort folder (<effort dir>\\artifacts\\<session>) or a gitignored path.', { worktree });
}

/** Default output folder: <effort dir>\artifacts\<session>, else a temp folder. */
export function defaultOutDir({ effortDir, session, env = process.env } = {}) {
  const eff = effortDir || env.FACTORY_EFFORT_DIR || (env.FACTORY_STATUS_DIR ? path.dirname(env.FACTORY_STATUS_DIR) : null);
  const who = String(session || env.FACTORY_SESSION || 'manual').replace(/[^A-Za-z0-9._-]/g, '-');
  return eff ? path.join(eff, 'artifacts', who) : path.join(os.tmpdir(), 'factory-browser-check', who);
}

// ---------- browsers ----------

/** Installed Edge or Chrome (no download, ever). Returns { kind: 'msedge'|'chrome', path } or null. */
export function findBrowser({ prefer, env = process.env } = {}) {
  const pf = env.ProgramFiles || 'C:\\Program Files';
  const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = env.LOCALAPPDATA || '';
  const candidates = [
    ['msedge', path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe')],
    ['msedge', path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe')],
    ['chrome', path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe')],
    ['chrome', path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe')],
    ...(local ? [['chrome', path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe')]] : []),
    ['msedge', '/usr/bin/microsoft-edge'], ['chrome', '/usr/bin/google-chrome'], ['chrome', '/usr/bin/google-chrome-stable'],
    ['msedge', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
    ['chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
  ];
  const found = candidates.filter(([, p]) => existsSync(p));
  const pick = (prefer && found.find(([k]) => k === prefer)) || found[0];
  return pick ? { kind: pick[0], path: pick[1] } : null;
}

/** playwright or playwright-core resolvable from the repo's own node_modules, or null. Never installs. */
export function resolvePlaywright(repo) {
  if (!repo) return null;
  const req = createRequire(path.join(path.resolve(repo), 'package.json'));
  for (const name of ['playwright', 'playwright-core']) {
    try {
      return { name, entry: req.resolve(name) };
    } catch { /* not there */ }
  }
  return null;
}

/** A loopback port nothing listens on (bound, then closed): the dead proxy. */
async function deadPort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** The off-host block, as browser flags. */
export function blockArgs(proxyPort, hosts = []) {
  return [
    `--proxy-server=http://127.0.0.1:${proxyPort}`,
    `--proxy-bypass-list=${['127.0.0.1', 'localhost', '[::1]', ...hosts].join(';')}`,
    `--host-resolver-rules=${['MAP * ~NOTFOUND', ...['127.0.0.1', 'localhost', ...hosts].map((h) => `EXCLUDE ${h}`)].join(', ')}`,
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-default-apps',
    '--disable-domain-reliability', '--disable-client-side-phishing-detection', '--no-first-run',
    '--no-default-browser-check', '--metrics-recording-only', '--disable-extensions',
  ];
}
export const describeBlock = (port) => `off-host blocked: every non-loopback request goes to a dead proxy 127.0.0.1:${port} `
  + '(bypass only 127.0.0.1, localhost, [::1]); DNS for other names maps to NOTFOUND; WebRTC non-proxied UDP disabled';

function removeDir(dir) {
  for (let i = 0; i < 20; i++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},250)']);
    }
  }
}

function runBrowser(exe, args, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => { child.kill(); }, timeoutMs);
    child.on('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
    child.on('error', (err) => { clearTimeout(timer); resolve({ code: -1, error: err, stdout, stderr }); });
  });
}

async function preflight(url, timeoutMs) {
  try {
    const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    return { status: r.status, location: r.headers.get('location') };
  } catch (err) {
    return { status: null, error: err.cause?.code || err.message };
  }
}

// ---------- the check ----------

/**
 * Look at an unmerged build inside the running app of a test environment (D81): only a host the repo's setup lists, chosen
 * by the owner; the changed files come from this machine (`serve`: glob=loopback url); and nothing can be saved.
 */
export function assertAppUrl(raw, hosts) {
  let u; try { u = new URL(raw); } catch { throw codedError('NOT_LOOPBACK', `not a URL: ${raw}`); }
  if (!/^https?:$/.test(u.protocol) || !hosts.includes(u.hostname)) throw codedError('NOT_LISTED', `${u.hostname} is not in this repo's setup under screens.hosts`);
  return u;
}
/** Requests that can save something. GraphQL reads are POSTs too: they are blocked with the rest. */
export const saves = (method) => !['GET', 'HEAD', 'OPTIONS'].includes(String(method).toUpperCase());

export async function browserCheck(opts = {}) {
  const appHosts = opts.appHosts || [];
  const u = appHosts.length ? assertAppUrl(opts.url, appHosts) : assertLoopbackUrl(opts.url);
  const blockSaving = appHosts.length > 0 || !!opts.blockSaving;
  const serve = (opts.serve || []).map((x) => { const i = x.indexOf('='); return { glob: x.slice(0, i), to: assertLoopbackUrl(x.slice(i + 1)).href }; });
  const url = u.href;
  const width = Number(opts.width) || 1280;
  const height = Number(opts.height) || 800;
  const timeoutMs = Number(opts.timeoutMs) || 30000;
  const outDir = path.resolve(opts.out || defaultOutDir({ effortDir: opts.effortDir, session: opts.session }));
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const slug = `${u.hostname}-${u.port || 'default'}${u.pathname}`.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/-+$/, '').slice(0, 60);
  const screenshot = path.join(outDir, `${stamp}-${slug}.png`);
  const outCheck = checkOutPath(screenshot); // throws OUT_IN_GIT before anything is created
  const log = [];
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok: !!ok, ...(detail !== undefined ? { detail: String(detail) } : {}) });
  if (outCheck.worktree) log.push(`output inside ${outCheck.worktree}, gitignored`);

  const pw = opts.noPlaywright ? null : resolvePlaywright(opts.repo);
  const browser = findBrowser({ prefer: opts.browser });
  if (!browser) throw codedError('NO_BROWSER', 'no installed Edge or Chrome found; nothing is ever downloaded or installed for this');
  if (opts.script && !pw) {
    throw codedError('NEEDS_PLAYWRIGHT', `--script needs playwright or playwright-core in the repo's own deps (--repo ${opts.repo || '(none)'}); `
      + 'never install it for this: ask your parent, or use --expect-text with the binary fallback');
  }
  if ((blockSaving || serve.length) && !pw) throw codedError('NEEDS_PLAYWRIGHT', 'blocking saves needs playwright or playwright-core in the repo\'s own deps');
  mkdirSync(outDir, { recursive: true });
  const proxyPort = await deadPort();
  const block = describeBlock(proxyPort);
  log.push(block);
  const profileDir = mkdtempSync(path.join(os.tmpdir(), 'factory-bc-profile-'));
  const host = u.hostname;
  const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
  const result = { url, host, port, mode: null, browser, screenshot: null, sidecar: null, checks, log, blocked: [], console_errors: [], page_errors: [] };
  try {
    if (pw) {
      result.mode = `playwright (${pw.name} from the repo, channel ${browser.kind})`;
      process.env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = '1';
      const mod = await import(pathToFileURL(pw.entry).href);
      const chromium = mod.chromium || mod.default?.chromium;
      if (!chromium) throw codedError('BAD_PLAYWRIGHT', `${pw.entry} exports no chromium`);
      const b = await chromium.launch({ channel: browser.kind, headless: true, args: blockArgs(proxyPort, appHosts), timeout: timeoutMs });
      try {
        const ctx = await b.newContext({ viewport: { width, height }, serviceWorkers: 'block', ...(opts.storageState ? { storageState: opts.storageState } : {}) });
        if (blockSaving) {
          if (!ctx.routeWebSocket) throw codedError('NEEDS_PLAYWRIGHT', 'this playwright is too old to block web sockets (1.48 or newer)');
          await ctx.routeWebSocket(/.*/, (ws) => { result.blocked.push(`socket ${ws.url()}`); ws.close(); });
        }
        await ctx.route('**/*', async (route) => {
          const req = route.request();
          let host = '';
          try { host = new URL(req.url()).hostname; } catch { /* data:, blob: */ }
          const scheme = req.url().split(':')[0];
          if (blockSaving && saves(req.method())) { result.blocked.push(`${req.method()} ${req.url()}`); return route.abort('blockedbyclient'); }
          const mine = serve.find((x) => globMatch(x.glob, new URL(req.url()).pathname));
          if (mine) return route.fulfill({ response: await route.fetch({ url: new URL(path.posix.basename(new URL(req.url()).pathname), mine.to).href }) });
          if (['data', 'blob'].includes(scheme) || isLoopbackHost(host) || appHosts.includes(host)) return route.continue();
          result.blocked.push(req.url());
          return route.abort('blockedbyclient');
        });
        const page = await ctx.newPage();
        page.on('console', (m) => { if (m.type() === 'error') result.console_errors.push(m.text()); });
        page.on('pageerror', (e) => result.page_errors.push(String(e?.message ?? e)));
        const resp = await page.goto(url, { waitUntil: 'load', timeout: timeoutMs });
        add('load', resp && resp.status() < 400, `HTTP ${resp ? resp.status() : 'none'}`);
        await page.waitForLoadState('networkidle', { timeout: Math.min(timeoutMs, 5000) }).catch(() => {});
        await page.screenshot({ path: screenshot, fullPage: true });
        result.screenshot = screenshot;
        if (opts.expectText) {
          const text = await page.evaluate(() => document.documentElement.innerText || '');
          add(`text "${opts.expectText}"`, text.includes(opts.expectText));
        }
        if (opts.script) {
          const smod = await import(pathToFileURL(path.resolve(opts.script)).href);
          const fn = typeof smod.default === 'function' ? smod.default : smod.check;
          if (typeof fn !== 'function') throw codedError('BAD_SCRIPT', `${opts.script} exports no default function (or check)`);
          try {
            const r = await fn(page, { url, log: (s) => log.push(`script: ${s}`) });
            if (Array.isArray(r)) for (const c of r) add(`script: ${c?.name ?? '?'}`, c?.ok, c?.detail);
            else if (typeof r === 'boolean') add('script', r);
            else add('script', true, 'returned without throwing');
          } catch (err) {
            add('script', false, err?.message ?? err);
          }
        }
        await ctx.close();
      } finally {
        await b.close();
      }
    } else {
      result.mode = `binary (${browser.kind} headless, screenshot and DOM only${opts.repo ? '; no playwright in the repo' : ''})`;
      const pre = await preflight(url, Math.min(timeoutMs, 10000));
      add('load', pre.status !== null && pre.status < 400, pre.status !== null ? `HTTP ${pre.status}` : `no response: ${pre.error}`);
      const common = ['--headless=new', '--disable-gpu', '--hide-scrollbars', `--user-data-dir=${profileDir}`,
        `--window-size=${width},${height}`, '--virtual-time-budget=5000', ...blockArgs(proxyPort)];
      const shot = await runBrowser(browser.path, [...common, `--screenshot=${screenshot}`, url], timeoutMs);
      const shotOk = existsSync(screenshot) && statSync(screenshot).size > 0;
      add('screenshot', shotOk, shotOk ? undefined : `browser exit ${shot.code}${shot.error ? `: ${shot.error.message}` : ''}`);
      if (shotOk) result.screenshot = screenshot;
      if (opts.expectText || opts.dumpDom) {
        const dom = await runBrowser(browser.path, [...common, '--dump-dom', url], timeoutMs);
        result.dom = dom.stdout;
        if (opts.expectText) add(`text "${opts.expectText}"`, dom.stdout.includes(opts.expectText));
      }
    }
  } finally {
    removeDir(profileDir);
  }
  result.pass = checks.length > 0 && checks.every((c) => c.ok);
  if (result.screenshot) {
    // Sidecar next to the PNG: which app (host and port) the screenshot shows, and what was checked (D74).
    const sidecar = `${result.screenshot}.json`;
    writeFileSync(sidecar, `${JSON.stringify({
      url, host, port, taken_at: new Date().toISOString(), screenshot: path.basename(result.screenshot),
      mode: result.mode, session: opts.session || process.env.FACTORY_SESSION || null,
      checks, pass: result.pass, blocked: result.blocked.length,
    }, null, 2)}
`);
    result.sidecar = sidecar;
  }
  return result;
}

// ---------- CLI ----------

const USAGE = `usage: browser-check.mjs <url> [--repo <worktree>] [--out <dir>] [--effort-dir D] [--session S]
                        [--script <file.mjs>] [--expect-text "<text>"] [--width 1280] [--height 800]
                        [--timeout <ms>] [--browser msedge|chrome] [--json]
  <url> must be http(s)://127.0.0.1, localhost or [::1]: the own app under test only (D73, category A).
  --repo: the worktree whose own playwright/playwright-core is used (installed browser by channel, no download);
          without it, or when the repo has neither, the installed Edge/Chrome binary takes a screenshot (and
          --expect-text reads the rendered DOM). --script (default export async (page, { url, log }) => checks:
          an array of { name, ok, detail }, a boolean, or throws) needs Playwright.
  --out: default <effort dir>\\artifacts\\<session> (--effort-dir/--session, else FACTORY_EFFORT_DIR or the parent of
          FACTORY_STATUS_DIR, and FACTORY_SESSION), else a temp folder. Refused inside a git worktree unless gitignored.
  --block-saving: every request that could save something is blocked (needs Playwright).
  --app: look at an unmerged build inside a test environment's running app instead of on loopback. The host must be in the
          repo's setup (screens.hosts), and saving is always blocked. --serve "<path glob>=http://127.0.0.1:<port>/dir/"
          (comma-separated) answers matching files from your build. --storage-state <file>: a sign-in the owner saved.
  Check your own app's port only (the server your session started). Each screenshot gets <name>.png.json beside it
  (url, host, port, time, checks). Every off-host request from the browser is blocked (the app's own server is not
  constrained by this: the L rules govern it). Nothing is ever installed or downloaded. Exit 0 pass, 1 fail, 2 refused.`;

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

async function listedHosts(repo) {
  if (!repo) throw codedError('NOT_LISTED', '--app needs --repo');
  const { loadSetup } = await import('./setup.mjs');
  const { hosts } = loadSetup(repo).setup.screens;
  if (!hosts?.length) throw codedError('NOT_LISTED', 'this repo\'s setup lists no screens.hosts');
  return hosts;
}

async function main(argv) {
  const { pos, flags } = parseArgs(argv);
  if (!pos[0] || flags.help) { console.error(USAGE); return 2; }
  const str = (k) => (typeof flags[k] === 'string' ? flags[k] : undefined);
  const res = await browserCheck({
    url: pos[0], repo: str('repo') || str('cwd'), out: str('out'), effortDir: str('effort-dir'), session: str('session'),
    script: str('script'), expectText: str('expect-text'), width: str('width'), height: str('height'),
    timeoutMs: str('timeout'), browser: str('browser'), blockSaving: flags['block-saving'] === true,
    serve: str('serve') ? str('serve').split(',') : [], storageState: str('storage-state'),
    appHosts: flags.app === true ? await listedHosts(str('repo')) : [],
  });
  if (flags.json) {
    const { dom, ...rest } = res;
    console.log(JSON.stringify(rest, null, 2));
  } else {
    console.log(`url: ${res.url} (host ${res.host}, port ${res.port})`);
    console.log(`mode: ${res.mode} (${res.browser.path})`);
    for (const l of res.log) console.log(l);
    console.log(`screenshot: ${res.screenshot ?? '(none)'}${res.screenshot ? ` (port ${res.port})` : ''}`);
    if (res.sidecar) console.log(`sidecar: ${res.sidecar}`);
    for (const c of res.checks) console.log(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.name}${c.detail ? `: ${c.detail}` : ''}`);
    if (res.blocked.length) console.log(`blocked off-host requests (${res.blocked.length}): ${res.blocked.slice(0, 10).join(', ')}`);
    if (res.page_errors.length) console.log(`page errors: ${res.page_errors.slice(0, 5).join(' | ')}`);
    if (res.console_errors.length) console.log(`console errors: ${res.console_errors.slice(0, 5).join(' | ')}`);
    console.log(res.pass ? 'PASS' : 'FAIL');
  }
  return res.pass ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => {
    console.error(`browser-check: ${err.code ? `${err.code}: ` : ''}${err.message}`);
    process.exitCode = ['NOT_LOOPBACK', 'OUT_IN_GIT', 'NOT_LISTED', 'NEEDS_PLAYWRIGHT', 'NO_BROWSER'].includes(err.code) ? 2 : 1;
  });
}
