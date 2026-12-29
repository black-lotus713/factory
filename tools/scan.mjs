#!/usr/bin/env node
// Repo scanner for the tune-categories step: reads a working repo and drafts what its profile
// should hold. Generic: no repo or fixture names. Never reads env values into anything it returns
// (env files are read for variable NAMES only; values are used in memory solely to redact them).
//
// scanRepo(repoDir) -> { questions, settled }
//   questions: things the owner must answer (one batch): deploy-ish scripts and deploy configs,
//              database/cache compose services (E resource + lease), external hosts in code (L),
//              check scripts (A light / E heavy). Each: { signature, verb, target, text, proposed, source, meta }.
//   settled:   facts the base category text already decides; not asked. Includes ready-made
//              `bindings` (local scripts -> A, and the default browser-test A binding on loopback, D73) and `owner_only` entries (env vars/secrets and main -> K,
//              rules files -> M), plus informational lists (ci, dockerfiles, compose, remotes, ...).
import path from 'node:path';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { signature } from './decisions.mjs';
import { parse as parseYaml } from './lib/yaml.mjs';

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.factory', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.svelte-kit',
  'vendor', 'target', '.venv', 'venv', '__pycache__', '.cache', '.turbo', '.parcel-cache', 'bower_components',
]);
const CODE_EXT = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx', '.vue', '.svelte', '.astro',
  '.py', '.rb', '.go', '.java', '.kt', '.php', '.rs', '.cs', '.swift', '.sh', '.ps1', '.dart', '.ex', '.exs',
]);
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILES = 5000;

// Database / cache / broker images or service names => shared local resource (E under a lease).
const RESOURCE_RE = /\b(postgres(?:ql)?|postgis|mysql|mariadb|mongo(?:db)?|redis|valkey|keydb|memcached|elasticsearch|opensearch|rabbitmq|kafka|zookeeper|nats|minio|cockroach(?:db)?|clickhouse|neo4j|cassandra|scylla|couchdb|dynamodb-local|localstack|mssql|sqlserver|azure-sql-edge|oracle|timescale(?:db)?|supabase|influxdb|meilisearch|typesense|mailhog|mailpit)\b/i;

// Deploy configs => deploy question (proposed K unless the file says staging/preview).
const DEPLOY_CONFIGS = [
  ['vercel.json', 'Vercel'], ['now.json', 'Vercel'], ['netlify.toml', 'Netlify'], ['fly.toml', 'Fly.io'],
  ['Procfile', 'Procfile (Heroku-style platform)'], ['app.json', 'Heroku app.json'], ['render.yaml', 'Render'],
  ['railway.json', 'Railway'], ['railway.toml', 'Railway'], ['app.yaml', 'Google App Engine'],
  ['wrangler.toml', 'Cloudflare Workers'], ['wrangler.json', 'Cloudflare Workers'], ['serverless.yml', 'Serverless Framework'],
  ['serverless.yaml', 'Serverless Framework'], ['amplify.yml', 'AWS Amplify'], ['firebase.json', 'Firebase'],
  ['.platform.app.yaml', 'Platform.sh'], ['nixpacks.toml', 'Nixpacks (Railway/Coolify)'], ['captain-definition', 'CapRover'],
  ['apprunner.yaml', 'AWS App Runner'], ['skaffold.yaml', 'Skaffold/Kubernetes'], ['docker-stack.yml', 'Docker Swarm stack'],
];

const CI_FILES = [
  '.gitlab-ci.yml', '.travis.yml', 'azure-pipelines.yml', 'bitbucket-pipelines.yml', 'Jenkinsfile',
  '.circleci/config.yml', '.drone.yml', 'appveyor.yml', '.woodpecker.yml', 'cloudbuild.yaml',
];

// Hosts that are documentation/schema identifiers, reserved example domains or local addresses.
const IGNORED_HOSTS = new Set([
  'localhost', '0.0.0.0', 'host.docker.internal', 'www.w3.org', 'w3.org', 'json-schema.org', 'schema.org',
  'purl.org', 'xmlns.com', 'opensource.org', 'spdx.org', 'creativecommons.org', 'developer.mozilla.org',
  'nodejs.org', 'www.npmjs.com', 'npmjs.com', 'npm.im', 'github.com', 'www.github.com', 'gitlab.com',
  'semver.org', 'tools.ietf.org', 'datatracker.ietf.org', 'www.ietf.org', 'www.rfc-editor.org', 'example.invalid',
  'en.wikipedia.org', 'stackoverflow.com', 'reactjs.org', 'react.dev', 'typescriptlang.org', 'www.typescriptlang.org',
]);
const IGNORED_SUFFIXES = ['.localhost', '.local', '.example', '.invalid', 'example.com', 'example.org', 'example.net'];

const CHECK_TOKENS = new Set(['test', 'tests', 'lint', 'build', 'typecheck', 'type-check', 'types', 'tsc', 'e2e', 'check', 'verify', 'ci', 'coverage', 'format-check', 'spec', 'integration']);
const HEAVY_RE = /\b(e2e|playwright|cypress|integration|puppeteer|webdriver|selenium|testcontainers|docker\s+compose|docker-compose)\b/i;
const DEPLOY_NAME_RE = /(^|[:._-])(deploy|release|publish|ship|promote)([:._-]|$)/i;
const DEPLOY_BODY_RE = /\b(vercel\s+(?:deploy|--prod)|netlify\s+deploy|fly\s+deploy|flyctl\s+deploy|railway\s+up|wrangler\s+(?:deploy|publish)|firebase\s+deploy|serverless\s+deploy|sls\s+deploy|npm\s+publish|pnpm\s+publish|yarn\s+publish|gh\s+release|git\s+push|heroku\s|kubectl\s+apply|helm\s+(?:upgrade|install)|terraform\s+apply|cdk\s+deploy|deploy-?hook)\b/i;
const STAGING_RE = /\b(stag(?:e|ing)?|preview|dev(?:elop(?:ment)?)?|qa|test(?:ing)?|sandbox|uat)\b|(?:^|[:._-])(stag(?:e|ing)?|preview|dev|qa|uat)(?:[:._-]|$)/i;
const PROD_RE = /\b(prod(?:uction)?|live|main|master|release|publish)\b|(?:^|[:._-])(prod(?:uction)?|live)(?:[:._-]|$)/i;

// Default A binding in every new profile (D73, the owner 2026-12-05): any session holding A may render, screenshot
// and script-check its own app on loopback with tools/browser-check.mjs. Settled by this decision, never asked.
// Loopback only, so never L (anything leaving the machine stays L). Each entry cites the owner's decision
// (`decision: BROWSER_TEST_DECISION`, D74): their 2026-12-05 answer is the recorded answer, no per-repo decisions line.
// Per-repo opt-out only through a growth answer from the owner (a deny for the signature, which then wins).
export const BROWSER_TEST_SCOPE = 'own app under test only, on loopback (http(s)://127.0.0.1 or localhost); headless; '
  + 'an already-installed browser (Edge/Chrome channel) or playwright/playwright-core already in the repo deps, '
  + 'never a browser download (PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1) or any install; every off-host request blocked; '
  + 'screenshots and artifacts outside git (effort folder), never committed; via tools/browser-check.mjs';
export const BROWSER_TEST_DECISION = 'D73 (the owner 2026-12-05)';
export const BROWSER_TEST_BINDINGS = Object.freeze(['127.0.0.1', 'localhost'].map((target) => Object.freeze({
  verb: 'browser-test', target, category: 'A', scope: BROWSER_TEST_SCOPE, decision: BROWSER_TEST_DECISION,
})));

// ---------- small helpers ----------

function readText(file) {
  try {
    const st = statSync(file);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

const rel = (repoDir, p) => path.relative(repoDir, p).split(path.sep).join('/');

function walk(repoDir) {
  const out = [];
  const stack = [repoDir];
  while (stack.length && out.length < MAX_FILES) {
    const dir = stack.pop();
    let names;
    try {
      names = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    names.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of names) {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) {
        if (!SKIP_DIRS.has(d.name)) stack.push(p);
      } else if (d.isFile()) out.push(p);
    }
  }
  return out.sort();
}

/** Names from KEY=value lines; values are returned separately only so callers can redact them. */
function parseEnvFile(text) {
  const names = [];
  const values = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    names.push(m[1]);
    let v = m[2].trim().replace(/^(['"])(.*)\1$/, '$2');
    if (v.length >= 6) values.push(v);
  }
  return { names, values };
}

/** Build a redactor: known env values, KEY=value assignments for secret-looking keys, URL credentials. */
function makeRedactor(secretValues) {
  const vals = [...new Set(secretValues)].sort((a, b) => b.length - a.length);
  return (s) => {
    let t = String(s ?? '');
    for (const v of vals) t = t.split(v).join('<redacted>');
    t = t.replace(/\b([A-Za-z_][A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|AUTH|CREDENTIALS?|HOOK|DSN))=("[^"]*"|'[^']*'|\S+)/gi, '$1=<redacted>');
    t = t.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi, '$1<redacted>@');
    return t;
  };
}

function hostIgnored(host) {
  if (IGNORED_HOSTS.has(host)) return true;
  if (IGNORED_SUFFIXES.some((s) => host === s.replace(/^\./, '') || host.endsWith(s.startsWith('.') ? s : `.${s}`))) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    const [a, b] = host.split('.').map(Number);
    if (a === 127 || a === 10 || a === 0 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254)) return true;
  }
  if (!/\.[a-z][a-z0-9-]*$/.test(host) && !/^\d/.test(host)) return true; // no TLD-like suffix
  return false;
}

const HOST_RE = /\bhttps?:\/\/(?:[^\s/@'"`]+@)?([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)(?::\d+)?/gi;

function scriptRunner(repoDir) {
  if (existsSync(path.join(repoDir, 'pnpm-lock.yaml'))) return 'pnpm run';
  if (existsSync(path.join(repoDir, 'yarn.lock'))) return 'yarn run';
  if (existsSync(path.join(repoDir, 'bun.lockb')) || existsSync(path.join(repoDir, 'bun.lock'))) return 'bun run';
  return 'npm run';
}

function scriptKind(name, body) {
  if (DEPLOY_NAME_RE.test(name) || DEPLOY_BODY_RE.test(body)) return 'deploy';
  const tokens = name.toLowerCase().split(/[:._/]/);
  if (tokens.some((t) => CHECK_TOKENS.has(t))) return 'check';
  return 'local';
}

/** Compose services: { name, image } via the YAML subset, falling back to a line scan. */
function composeServices(text) {
  try {
    const doc = parseYaml(text);
    if (doc && typeof doc.services === 'object' && doc.services) {
      return Object.entries(doc.services).map(([name, s]) => ({
        name,
        image: typeof s?.image === 'string' ? s.image : null,
        build: s?.build !== undefined,
      }));
    }
  } catch { /* fall through to the line scan */ }
  const out = [];
  let inServices = false;
  let indent = null;
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    if (/^\S/.test(line)) { inServices = /^services\s*:/.test(line); cur = null; continue; }
    if (!inServices || !line.trim() || line.trim().startsWith('#')) continue;
    const ind = line.match(/^\s*/)[0].length;
    if (indent === null) indent = ind;
    const m = /^\s*([A-Za-z0-9._-]+)\s*:\s*$/.exec(line);
    if (ind === indent && m) { cur = { name: m[1], image: null, build: false }; out.push(cur); continue; }
    if (cur && ind > indent) {
      const im = /^\s*image\s*:\s*['"]?([^'"\s#]+)/.exec(line);
      if (im) cur.image = im[1];
      if (/^\s*build\s*:/.test(line)) cur.build = true;
    }
  }
  return out;
}

/** CI commands: `run:` / `script:` entries (single line and block forms). Informational only. */
function ciCommands(text) {
  const cmds = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(?:-\s*)?(run|script|command)\s*:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const val = m[3].trim();
    if (val && !/^[|>][-+]?$/.test(val)) {
      if (!val.startsWith('[') && !val.startsWith('{')) cmds.push(val.replace(/^['"]|['"]$/g, ''));
      continue;
    }
    const base = m[1].length;
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (!l.trim()) continue;
      const ind = l.match(/^\s*/)[0].length;
      if (ind <= base) break;
      const t = l.trim().replace(/^-\s+/, '');
      if (t && !t.startsWith('#')) cmds.push(t);
      i = j;
    }
  }
  return cmds;
}

function gitInfo(repoDir) {
  let gitDir = path.join(repoDir, '.git');
  if (!existsSync(gitDir)) return null;
  try {
    if (statSync(gitDir).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(gitDir, 'utf8'));
      if (!m) return null;
      gitDir = path.resolve(repoDir, m[1].trim());
      const common = path.join(gitDir, 'commondir');
      if (existsSync(common)) gitDir = path.resolve(gitDir, readFileSync(common, 'utf8').trim());
    }
  } catch {
    return null;
  }
  const config = readText(path.join(gitDir, 'config')) || '';
  const remotes = [];
  let curRemote = null;
  for (const line of config.split(/\r?\n/)) {
    const sec = /^\s*\[\s*remote\s+"([^"]+)"\s*\]/.exec(line);
    if (sec) { curRemote = { name: sec[1], url: null }; remotes.push(curRemote); continue; }
    if (/^\s*\[/.test(line)) { curRemote = null; continue; }
    const u = /^\s*url\s*=\s*(.+)$/.exec(line);
    if (curRemote && u) curRemote.url = u[1].trim();
  }
  const branches = new Set(['main']);
  const packed = readText(path.join(gitDir, 'packed-refs')) || '';
  for (const r of remotes) {
    const head = readText(path.join(gitDir, 'refs', 'remotes', r.name, 'HEAD'));
    const m = head && /ref:\s*refs\/remotes\/[^/]+\/(.+)/.exec(head);
    if (m) branches.add(m[1].trim());
  }
  if (existsSync(path.join(gitDir, 'refs', 'heads', 'master')) || /refs\/(heads|remotes\/[^/\s]+)\/master\b/.test(packed)) branches.add('master');
  return { remotes, mainBranches: [...branches] };
}

// ---------- the scan ----------

export function scanRepo(repoDir) {
  repoDir = path.resolve(repoDir);
  if (!existsSync(repoDir) || !statSync(repoDir).isDirectory()) {
    const e = new Error(`not a directory: ${repoDir}`);
    e.code = 'NOT_A_REPO';
    throw e;
  }
  const files = walk(repoDir);
  const relFiles = files.map((f) => rel(repoDir, f));
  const base = (r) => r.split('/').pop();

  // Env var names (never values). Values stay in memory only, to redact them from any text we emit.
  const envNames = new Set();
  const secretValues = [];
  const envFiles = [];
  for (const r of relFiles) {
    if (!/^\.env(\..+)?$/i.test(base(r)) && !/\.env$/i.test(base(r))) continue;
    const t = readText(path.join(repoDir, r));
    if (t == null) continue;
    envFiles.push(r);
    const { names, values } = parseEnvFile(t);
    names.forEach((n) => envNames.add(n));
    secretValues.push(...values);
  }
  const redact = makeRedactor(secretValues);

  const questions = [];
  const settled = {
    repo: path.basename(repoDir),
    bindings: [],
    owner_only: [],
    scripts: { local: [], deploy: [], checks: [] },
    ci: [],
    dockerfiles: [],
    compose: [],
    deploy_configs: [],
    env_files: envFiles,
    env_var_names: [...envNames].sort(),
    remotes: [],
    hosts: [],
    test_setup: [],
  };
  const addQuestion = (q) => {
    const sig = signature({ verb: q.verb, target: q.target });
    if (questions.some((x) => x.signature === sig)) return;
    questions.push({ signature: sig, ...q, text: redact(q.text) });
  };
  const addPO = (verb, target, category, reason) => {
    const e = { verb, target, category, reason };
    if (!settled.owner_only.some((x) => signature(x) === signature(e))) settled.owner_only.push(e);
  };

  // package.json scripts
  const pkgText = readText(path.join(repoDir, 'package.json'));
  let pkg = null;
  if (pkgText) {
    try { pkg = JSON.parse(pkgText); } catch { pkg = null; }
  }
  if (pkg?.name) settled.repo = String(pkg.name);
  const runner = scriptRunner(repoDir);
  for (const [name, rawBody] of Object.entries(pkg?.scripts || {})) {
    const body = redact(String(rawBody));
    const kind = scriptKind(name, String(rawBody));
    const target = `npm script ${name}`;
    if (kind === 'deploy') {
      settled.scripts.deploy.push(name);
      const hay = `${name} ${body}`;
      const staging = STAGING_RE.test(hay) && !/\b(prod(?:uction)?|live)\b|(?:^|[:._-])prod(?:uction)?(?:[:._-]|$)/i.test(hay);
      const cat = staging ? 'J' : 'K';
      addQuestion({
        verb: 'run', target, kind: 'deploy', source: 'package.json',
        text: `package.json script "${name}" runs \`${body}\`: it looks like a deploy/release. May sessions run it, and under which category? `
          + `Proposed ${cat}${staging ? ' (promote to staging; the integrator after a green gate)' : ' (production/releases: The owner only)'}. Say the scope (which environment/target) and whether it is permanent or for one effort.`,
        proposed: { category: cat, scope: staging ? `${name} only (staging)` : `${name} only` },
        meta: { script: name, command: `${runner} ${name}` },
      });
    } else if (kind === 'check') {
      settled.scripts.checks.push(name);
      const heavy = HEAVY_RE.test(`${name} ${body}`);
      addQuestion({
        verb: 'run', target, kind: 'check', source: 'package.json',
        text: `package.json check script "${name}" runs \`${body}\`. Answer category A if it is a light check sessions run freely in their own worktree, `
          + `or E if it is heavy (needs the shared \`heavy\` lease). Proposed ${heavy ? 'E (heavy)' : 'A (light)'}.`,
        proposed: { category: heavy ? 'E' : 'A', scope: 'own worktree' },
        meta: { check: { name, command: `${runner} ${name}` } },
      });
    } else {
      settled.scripts.local.push(name);
      settled.bindings.push({ verb: 'run', target, category: 'A', scope: 'own worktree' });
    }
  }

  // Test setup (informational)
  for (const r of relFiles) {
    const b = base(r);
    if (/^(jest|vitest|playwright|cypress|karma|mocha|ava)\.config\.[cm]?[jt]s$/.test(b) || /^\.mocharc/.test(b) || b === 'pytest.ini' || b === 'tox.ini') settled.test_setup.push(r);
  }
  for (const d of ['test', 'tests', '__tests__', 'spec', 'e2e']) if (existsSync(path.join(repoDir, d))) settled.test_setup.push(`${d}/`);

  // CI files (informational: commands recorded, nothing asked)
  for (const r of relFiles) {
    const isWorkflow = /^\.github\/workflows\/[^/]+\.ya?ml$/.test(r);
    if (!isWorkflow && !CI_FILES.includes(r)) continue;
    const t = readText(path.join(repoDir, r)) || '';
    settled.ci.push({ file: r, commands: ciCommands(t).map(redact) });
  }

  // Dockerfiles (informational: building images locally is A)
  for (const r of relFiles) if (/^(Dockerfile(\..+)?|.+\.Dockerfile|Containerfile)$/i.test(base(r))) settled.dockerfiles.push(r);

  // docker compose services
  for (const r of relFiles) {
    if (!/^(docker-)?compose([.-][^/]*)?\.ya?ml$/i.test(base(r))) continue;
    const t = readText(path.join(repoDir, r));
    if (t == null) continue;
    for (const s of composeServices(t)) {
      const isResource = RESOURCE_RE.test(`${s.image || ''} ${s.name}`);
      settled.compose.push({ file: r, service: s.name, image: s.image, resource: isResource });
      if (!isResource) continue;
      const what = RESOURCE_RE.exec(`${s.image || ''} ${s.name}`)[1].toLowerCase();
      const id = `compose-${s.name}`.replace(/[^A-Za-z0-9._:-]/g, '-');
      addQuestion({
        verb: 'use', target: `compose service ${s.name}`, kind: 'resource', source: r,
        text: `${r} service "${s.name}" (image ${s.image || '(built locally)'}) looks like a shared ${what} resource. `
          + `Proposed: category E under an exclusive lease "${id}". Say allow/deny, the category, the scope (e.g. one private database per session), `
          + 'permanent or one effort, and optionally kind exclusive or counted with slots.',
        proposed: { category: 'E', scope: `compose service ${s.name}`, kind: 'exclusive' },
        meta: { resource: { id, description: `${r} service ${s.name}${s.image ? ` (${s.image})` : ''}` } },
      });
    }
  }

  // Deploy configs
  for (const [file, platform] of DEPLOY_CONFIGS) {
    for (const r of relFiles.filter((x) => base(x) === file)) {
      const hay = r;
      const staging = STAGING_RE.test(hay) && !PROD_RE.test(hay);
      const cat = staging ? 'J' : 'K';
      settled.deploy_configs.push({ file: r, platform });
      addQuestion({
        verb: 'deploy', target: `via ${r}`, kind: 'deploy', source: r,
        text: `Deploy config ${r} (${platform}) found. Who may deploy with it, and to which environment? Proposed ${cat}`
          + `${staging ? ' (staging)' : ' (production or unknown target: The owner only)'}. Say allow/deny, category, scope and duration.`,
        proposed: { category: cat, scope: `${r} only` },
        meta: { config: r },
      });
    }
  }

  // External hosts in code
  const hosts = new Map();
  for (const r of relFiles) {
    const b = base(r);
    if (/^\.env/i.test(b)) continue;
    if (!CODE_EXT.has(path.extname(b).toLowerCase())) continue;
    const t = readText(path.join(repoDir, r));
    if (t == null) continue;
    for (const m of t.matchAll(HOST_RE)) {
      const host = m[1].toLowerCase();
      if (hostIgnored(host)) continue;
      if (!hosts.has(host)) hosts.set(host, new Set());
      hosts.get(host).add(r);
    }
  }
  for (const [host, where] of [...hosts.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const list = [...where].sort();
    settled.hosts.push({ host, files: list });
    addQuestion({
      verb: 'call', target: host, kind: 'external', source: list[0],
      text: `Code calls the external host ${host} (in ${list.slice(0, 3).join(', ')}${list.length > 3 ? ', ...' : ''}). `
        + 'Anything external is L (the owner only) by default. Say allow/deny, category, scope (which calls) and duration.',
      proposed: { category: 'L', scope: `calls to ${host}` },
      meta: { host },
    });
  }

  // Settled by the base text: env vars and secrets (K), main (K), the rules (M).
  for (const n of settled.env_var_names) addPO('change', `env var ${n}`, 'K', 'env vars and secrets are K (base categories)');
  if (settled.env_var_names.length) addPO('change', 'env var *', 'K', 'env vars and secrets are K (base categories)');
  const git = gitInfo(repoDir);
  if (git) {
    settled.remotes = git.remotes.map((r) => ({ name: r.name, url: r.url ? redact(r.url) : null }));
    for (const b of git.mainBranches) {
      for (const r of git.remotes) addPO('push', `${r.name} ${b}`, 'K', `${b} is K (base categories)`);
      addPO('merge', `into ${b}`, 'K', `${b} is K (base categories)`);
    }
  }
  // Default A binding (D73): headless browser checks of the session's own app on loopback. Settled, never asked.
  for (const e of BROWSER_TEST_BINDINGS) settled.bindings.push({ ...e });
  addPO('edit', 'CLAUDE.md', 'M', 'the rules are M (base categories)');
  addPO('edit', '.claude/*', 'M', 'the rules are M (base categories)');
  addPO('edit', '.factory/*', 'M', 'profiles, authority files and decisions are M (base categories)');

  return { repo: settled.repo, questions, settled };
}

// ---------- CLI ----------

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const repo = process.argv[2];
  if (!repo) {
    console.error('usage: scan.mjs <repo>   (prints the scan as JSON)');
    process.exitCode = 2;
  } else {
    try {
      console.log(JSON.stringify(scanRepo(repo), null, 2));
    } catch (err) {
      console.error(`scan: ${err.code ? `${err.code}: ` : ''}${err.message}`);
      process.exitCode = 1;
    }
  }
}
