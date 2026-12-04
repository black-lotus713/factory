# Decisions

## D1: Lease ledger lock = O_EXCL lock file + serialized stale break
`tools/lib/lock.mjs`: `<home>/machine/leases.lock` created with 'wx' holding {pid, at, token}, jittered retry (60s timeout). Stale = pid dead or >30s old; breaking goes through a second 'wx' file (`leases.lock.break`) and re-checks the token, so a fresh lock is never stolen.

## D2: Ledger writes are temp + fsync + rename, retried on EPERM/EBUSY/EACCES
ESET causes transient EPERM on Windows; renames, reads and log appends retry with backoff. The log is appended under the same lock.

## D3: Only new requests are logged; re-requests and conflicts write nothing
A holder's or queued session's re-request returns its current status without touching the ledger or log, so each session has exactly one 'grant' entry (queue promotions log 'grant' with from:'queue'). RESOURCE_CONFLICT is thrown before any write.

## D4: Reconcile also revokes stale queued requests; dead statuses widened
Queued entries whose session is gone are revoked (logged with was:'queued') so they can't be promoted later. Dead statuses: stopped, exited, killed, dead, failed, terminated, completed. Defaults: heavy counted/2/60 min, e2e-stack exclusive/90 min; other counted resources must declare slots.

## D5: Own YAML subset (tools/lib/yaml.mjs); the emitter double-quotes every string
Zero dependencies (npm install would be an external call). The emitter quotes all strings JSON-style and uses flow lists only for scalars, so values like `test-db:*`, `node --test` or `"true"` round-trip exactly; the parser also reads hand-written YAML (plain/single-quoted scalars, comments, flow lists/maps) and throws on anchors, tags and block scalars rather than guessing.

## D6: Own JSON Schema subset (tools/lib/jsonschema.mjs); K/L/M also checked in code
Schemas in `schemas/` drive validation, but status, profile and authority validation also reject K/L/M with explicit code, so an edit to a schema file alone can never let a session hold them.

## D7: Version hashes ignore CRLF vs LF
`versions.json` stores sha256 of the file text with CRLF normalised to LF, so git autocrlf checkouts don't look like edits; any other change (or a missing or unrecorded -vN file) fails `verifyVersions` and `loadProfile` throws VERSION_EDITED. Writing a new version also refuses while an old one is edited.

## D8: Status writes are sync, atomic, and log one line per change
`writeSnapshot` validates before touching disk, writes temp + fsync + rename (rename retried on EPERM/EBUSY/EACCES), then appends one log line; long `last_action`/`next_step` are clipped to 500 chars in the log only. `answerNeed` writes a `need_answered` line instead of a snapshot line, so each change is still exactly one line.

## D9: Follow-up replies merge over the partial answer
`decisions.resolve` merges each follow-up reply over the earlier valid parts (invalid parts are dropped), so Patrick can answer only what was missing; only the final clear answer is recorded. No reply => NO_ANSWER; still unclear after maxRounds => UNCLEAR_ANSWER. An effort-scoped answer requires the effort name.

## D10: Authority text must match its slot; loadProfile returns null when there is none
`writeAuthorityVersion` refuses text whose json `version` isn't the next free N (VERSION_MISMATCH), so a file's name and contents always agree. `loadProfile` returns null for a repo with no profile yet (adopt's first run). classify order: patrick_only, denied, bindings, else hold; a target ending in `*` is a prefix wildcard.

## D11: Heartbeat hook never fails and is silent outside the factory
`tools/heartbeat.mjs` writes nothing unless FACTORY_SESSION and FACTORY_STATUS_DIR are set, swallows every error and exits 0. `turn_started` is reset on UserPromptSubmit/SessionStart events (or `--turn-start`) and kept across PostToolUse calls; `last_tool` is the tool name only (never its input, which may hold secrets).

## D12: Scanner signatures and what is settled vs asked
Signatures: `run npm script <name>`, `use compose service <name>` (resource `compose-<name>`), `call <host>`, `deploy via <config file>`. Settled (never asked): other scripts -> A bindings; env var names -> patrick_only K `change env var <NAME>` (+ `env var *`); `merge into main`/`push <remote> main` -> K when a .git exists; CLAUDE.md, .claude/*, .factory/* -> M. CI files, Dockerfiles, test setup are recorded as info only.

## D13: Env values are read only to redact them
The scanner reads .env* names; values stay in memory solely to scrub them (and secret-looking KEY=value pairs and URL credentials) from question text, so nothing under .factory can hold them. Hosts are scanned in code files only (not .env, docs or package.json); local/private IPs, reserved example domains and doc/schema hosts (w3.org, json-schema.org, github.com, ...) are ignored.

## D14: adopt merges into the current profile and writes only on change
The next profile = current profile + settled K/M entries (always win) + local A scripts (only where nothing exists) + one entry per decision, replaced in place by signature, so a re-run is byte-identical and growth entries survive. Partial answers are still recorded, but any unanswered question => `incomplete`, no profile. A check answered E is heavy and leases the counted `heavy` resource (2 slots).

## D15: Growth only adds entries; effort-scoped bindings carry `effort`
handleUnmapped never edits role_grants, authority files or existing entries. An allow writes a binding and returns needsNewAuthority: true (the profile version changed; `grantMissing` says whether the session also lacks the category). An effort-scoped allow adds `effort: <name>` to the binding; `growth.classifyFor` ignores bindings of other efforts (plain `profile.classify` does not). No clear answer => `resolution: 'hold', pending: true`, nothing written.

## D16: Brief templates = briefs/core.md + one file per role, `{{core}}` include
Each role template pulls in the shared core with `{{core}}`, rendered first; every other `{{name}}` is a plain placeholder (list in docs/design.md 9.4). A missing value is an error in dry-run's renderer, so templates and renderer can't drift silently.

## D17: state.md's first two lines carry the orchestrator's name and id
`orchestrator_name:` / `orchestrator_id:` lines, kept current by the orchestrator (dry-run sets the first id), are what tools/watchdog.ps1 reads. Watchdog's own record (restarts, notifications sent) is `<effort>\watchdog.json`; deleting it re-arms the one restart.

## D18: Watchdog notifies by Windows toast, falling back to msg.exe, always logging
PowerShell 5.1 WinRT toast under the PowerShell app id; msg.exe if the toast fails (absent on Windows 10 Home); every notice also goes to `<effort>\watchdog.log`. One notice per (orchestrator id, reason).

## D19: Sessions get the effort folder via --add-dir; the factory is referenced by path
Launch commands add `--add-dir <effort dir>` (placed before another flag, since it is variadic) so status files and briefs outside the worktree are writable. Skills and briefs are read from C:\factory by absolute path; nothing is installed into the working repo.

## D20: Work items without a forge issue live in the effort folder
`<effort>\issues\<item>\issue.md` holds the item text (the dry run's items have no GitHub issue); specs still go to `specs/<item>/` in the working repo, as the factory's write-spec skill says.

## D21: Dry run: no coordinators or spec sessions; orchestrator parents two Sonnet workers
To keep cost down, the dry-run effort README says the items are trivial: the orchestrator launches task workers (Sonnet, roles task_worker A,B) and one integrator (Sonnet, A,C,D) directly; the item text is the plan. Restart launches a replacement under a new name (`dryrun-orch-2`) so the `.parent` rewrite path is exercised.

## D22: Dry-run trust check reads ~/.claude.json, fails closed
Trusted = `projects[<dir or ancestor>].hasTrustDialogAccepted === true` (case-insensitive, slash-normalised). Unknown or false => print "run claude there once" and exit 2; a "not trusted" launch error is caught as well. Only those two fields are read.

## D23: Dry run sets a local git identity only if none is configured
In the throwaway sample repo only (`factory dry-run <dry-run@factory.invalid>`), so session commits can't fail there; nothing global is touched.

## D24: Effort-scoped bindings expire in classify itself
`profile.classify(profile, action, { effort })`: a binding tagged `effort: <name>` grants only when `effort` equals it; with no effort given it never grants (the action holds unless something else matches). patrick_only and denied entries narrow, so they apply whatever their effort tag. `growth.classifyFor` now delegates to it; `renderAuthority` lists only bindings that apply to its effort; the CLI takes `--effort` and briefs/core.md passes `--effort {{effort}}`. Supersedes the "(plain `profile.classify` does not)" note in the growth entry.

## D25: Patrick's answers on authority questions (2026-12-03)
Base-text actions (B push own branch, C routine forge writes, D gate merge) count as mapped without profile bindings. J stays Patrick-only by default. Approving an answer approves the profile/authority versions rendered from it (no second approval). N is granted per effort. Committing `.factory\` still open.

## D26: Two factories: the base factory and the living factory (Patrick, 2026-12-03)
The BASE factory is C:\factory: base categories A-N, tools, briefs, skills; it changes only by a new factory version. The LIVING factory is `<repo>\.factory\` in each product repo, committed in that repo's own git, and matures with the product. `.factory\` holds only the repo-specific layer (profile versions, versions.json, decisions.jsonl, repo categories inside the profile); tools, briefs and skills always run from C:\factory, never from the product repo.

## D27: No commit-to-main path; factory changes travel on factory/<effort> (Patrick, 2026-12-03)
Factory changes are committed only on a dedicated branch `factory/<effort>` (adoption: `factory/adopt`) and contain only `.factory/` paths. The integrator may merge a `factory/*` branch into the gate (category D, like any green branch); it reaches main only by Patrick's main merge (K). Nothing in the factory merges into main or pushes main. Supersedes "Committing `.factory\` still open" in D25. D25's answer still stands: approving an answer approves the profile/authority versions rendered from it, so the orchestrator commits them without a second approval.

## D28: tools/factory-commit.mjs is the only committer of .factory
Worktree: `<FACTORY_HOME>\efforts\<repo>\<name>\factory-wt` on `factory/<name>` (repo = basename of the main checkout; name = effort or `adopt`, letters/digits/`._-`). `ensure` starts the branch from, in order: the local branch, `<remote>/factory/<name>`, the base (local, else `<remote>/<base>`; default `gate`), with `--no-track` so it never gets an upstream such as gate or main. `commit` refuses (non-zero, nothing committed) when: the worktree isn't a worktree root; HEAD is detached or not `factory/*`; the branch is main, master or the remote default branch (local `<remote>/HEAD`, else `git ls-remote --symref`); anything is already staged outside `.factory/`. It stages with `git add -A -- .factory`, re-checks the index, commits with the pathspec `-- .factory` as well, and checks the commit's paths (undoing it with a soft reset if anything were outside). Pre-staged `.factory/` paths are simply included. Push only with `--push`: `git push <remote> refs/heads/factory/<n>:refs/heads/factory/<n>` (full refs: explicit and unambiguous next to a tag of the same name), never bare, never forced, refused if the target is protected. No hooks or signing are bypassed.

## D29: During an effort, .factory is read and written in the effort's factory worktree
Rule: the `.factory` in force for an effort is the one in `<effort dir>\factory-wt` (branch `factory/<effort>`, started from the gate); the main checkout's `.factory` is never written by the factory. Every tool's repo argument (profile, decisions, growth) is that worktree; `factory-commit.mjs` and `adopt.mjs` take the main checkout and locate the worktree themselves. Briefs get a `{{factory_wt}}` placeholder (core classifies against it; profile_file and decisions_file point into it). The orchestrator runs `factory-commit ensure` in restart step 1, runs growth in the worktree, then `factory-commit commit --push` after each growth step that wrote anything, and asks the integrator to merge `factory/<effort>` into the gate. `growth.mjs handle` refuses a git checkout that isn't on `factory/*`. `adopt.mjs apply` works in the `factory/adopt` worktree (`factory/<effort>` with `--effort`; `--base`, default gate), and commits `.factory` there even when the batch is incomplete (recorded answers are Patrick's); `--push` pushes it. `adopt.mjs <repo>` and `scan` read the adopt worktree when it exists. The dry run commits only the sample product to main, adopts on `factory/adopt`, and starts `factory/dryrun` from `factory/adopt` (no gate merge needed).

## D30: Integrator rules for factory/* branches
A `factory/*` branch is merged like any green branch, but only if `git diff --name-only <gate>...<branch>` is all `.factory/`, and a conflict inside `.factory/` is never resolved by a session (that would be editing the rules, M): the merge is aborted and reported as a need for Patrick.

## D31: Repo categories (Patrick, 2026-12-03)
Repo-specific categories beyond A-N are an additive layer. Ids: one or two letters from O to Z (O..Z, then OO, OP, ... ZZ; `nextCategoryId` gives the next free one). Using only O-Z keeps every id clear of the base letters, so no id can read as a K, L or M sub-scope. The profile holds them as top-level `categories: [{ id, name, description, decision, created_at }]` (`decision` = the answer's signature, `created_at` = its answered_at). They are created only from an answer carrying `new_category: { id, name, description }` whose `category` is that id, with `answered_by` `patrick` or `patrick-direct` (else NOT_PATRICK, nothing recorded); the id must be unused. Growth and adopt never invent one: a recorded answer naming an undeclared, undefined category holds (UNKNOWN_CATEGORY). They are always grantable (bindings, role grants, authority grants), never Patrick-only: `patrick_only` still takes only K, L, M, and K/L/M can never be an id. `validateProfile` fails bindings, role grants and denied entries naming an unknown category; `classify` grants only base session categories and declared ids (fail closed). `checkClear(answer, { categories })` accepts declared ids; without the second argument it is exactly as before. `checkAnswer` adds the new_category check and is what `record`/`resolve` use. Authority files carry `repo_categories` in their json block; `validateAuthority` accepts grants of base session categories and of ids that block declares. The status schema accepts ids matching the pattern (it can't see the profile); K, L and M are still rejected everywhere, in schemas and in code.

## D32: NO_ANSWER carries the last follow-up
`decisions.resolve` puts the last follow-up question on a NO_ANSWER error, so `growth handle` with an unclear `--answer` and no `--followup` returns `pending` with the follow-up to ask Patrick (it used to return `followup: null`).

## D33: SPEC deviations from D26-D31
- SPEC: "Base categories are never edited by tuning; a change to this list is a new factory version." Still true: categories/base.md and A-N are untouched. Repo categories are an additive, per-repo layer in the profile, per Patrick 2026-12-03.
- SPEC: "Profiles change only through Patrick (category M)." Still true for content; the commit of `.factory` on `factory/<effort>` is made by the orchestrator through factory-commit.mjs, as Patrick decided (D27). Nothing reaches main without him.
- SPEC "Where state lives" and the repo layout gain `<effort dir>\factory-wt` and `tools/factory-commit.mjs`.

## D34: Concurrent efforts on one repo take turns under the lease factory-config:<repo> (Patrick, 2026-12-03)
Exclusive machine-wide lease in the `tools/leases.mjs` ledger (FACTORY_HOME); `<repo>` = basename of the main checkout (from the worktree's git common dir); holder = the writing session's name (`--holder`, default FACTORY_SESSION). `factory-commit.mjs lock` requests it (not granted at once => the request is withdrawn, `LEASE_BUSY`), fetches the remote, then syncs `factory/<name>` with the gate (`<remote>/<base>`, else local `<base>`), comparing `.factory/` only: (1) any other `factory/*` branch, local or remote-tracking, with `.factory` commits in neither the gate nor HEAD => `PENDING_FACTORY_MERGE` (needed because the lease is released at push, before the integrator merges; otherwise two efforts would still both write vN); (2) the gate's `.factory` commits all in HEAD => nothing to do; (3) HEAD an ancestor of the gate => `merge --ff-only`; (4) the pushed branch not in the gate => `NEEDS_GATE_MERGE` (a rebase would need a force push); (5) else `rebase` onto the gate (clean worktree required, else `DIRTY_WORKTREE`); a failed rebase is aborted => `REBASE_CONFLICT`, hold for Patrick. Any refusal releases the lease. `assertConfigLease` (holder holds it and HEAD has the gate's `.factory` commits, else `LEASE_NOT_HELD` / `STALE_FACTORY_BRANCH`) runs in `growth.handleUnmapped` before recording an answer and before writing a profile version (the `lease` option; no option => refused), in `decisions.mjs record` when the target is a git checkout, and in `commitFactory` (now async). `adopt.mjs apply` locks itself (holder `--holder`, FACTORY_SESSION, else `adopt-apply-<pid>`) and releases in `finally`; the library `adopt()` is unguarded (callers lock, as apply and the dry run do). `commit --push` releases after the push; without `--push` the lease stays held; `unlock` releases. Mechanics are logged to `<FACTORY_HOME>\machine\factory-config.log.jsonl` (lock, lock_busy, sync_refused, commit, unlock). Supersedes the "parallel efforts" open item.

## D35: The orchestrator's factory-commit right is in the authority file (Patrick, 2026-12-03)
`renderAuthority` always writes `"factory_commit": ["orchestrator"]` in the json block plus a section saying the orchestrator, and no other role or session, may commit and push `factory/<effort>` only through `tools/factory-commit.mjs`, that it is not a category and implies none. `validateAuthority` (code and schema) rejects any other value (another role, a category letter, a non-list, more than one entry); the key is optional, so older files still validate but carry no right. `factory-commit.mjs commit` refuses (`NO_FACTORY_COMMIT_RIGHT`) on `factory/<effort>` unless the effort's authority (`<effort dir>` = the worktree's parent) states it; `factory/adopt` (Patrick's tuning step) has no effort authority and is exempt. It cannot tell which session runs the command: the lease holder name is the only identity it sees. The orchestrator brief checks the key before its first factory commit.

## D36: Accepted as they are (Patrick, 2026-12-03)
- Repo categories in disguise (a repo category that is really a K, L or M action under another name): no mechanical check; only Patrick creates repo categories (D31), which is the safeguard.
- `answered_by` is trusted as for all records (status answers, decisions); nothing verifies it.
- The dry run's single seeding commit of the sample product to main, in its throwaway sample repo (D29), is accepted; it is not a path for product repos.

## D37: The launcher is installed into <repo>\.claude\ on factory/install, merged only by Patrick (Patrick, 2026-12-03)
`tools/install.mjs <repo> [--with-heartbeat] [--push] [--base main]` writes `.claude/skills/orchestrate/SKILL.md`, rendered from `templates/orchestrate/SKILL.md` (person-invoked, `disable-model-invocation: true`; it drives `tools/start-effort.mjs`, first `--print`, then the launch on Patrick's go). The skill records the factory's location (FACTORY_DIR at install time, else the installing script's factory folder) and the factory version (package.json) in a comment; FACTORY_DIR at run time overrides the path. Tools, briefs and skills still run from the factory; nothing is vendored. These files are the repo's rules (M): committed only on `factory/install` in `<FACTORY_HOME>\efforts\<repo>\install\factory-wt` (started from main by default, `--no-track`), by `factory-commit.mjs commit-install` (install mode, `commitInstall`): allowlist exactly `.claude/skills/orchestrate/**` and `.claude/settings.json`; any other staged, modified or untracked path anywhere in that worktree (another `.claude` file, anything in `.factory/`) => `OUTSIDE_INSTALL`, nothing committed; the commit's paths are re-checked (soft reset if outside). Every other guard as D28 (factory/* only, never main/master/default, explicit refspec push, no upstream). The `.factory` mode (`commit`), `lock`/`assertConfigLease` refuse `factory/install` (`RESERVED_BRANCH`), so `.factory` never travels on it. Files are written only when their text changes (CRLF-insensitive): a re-run with no change commits nothing and pushes only if the remote tip differs; a newer factory version (or a moved factory) rewrites them and prints the commit's diff. The main checkout's working tree is never touched. Narrows D19's "nothing is installed into the working repo": only this launcher (and the optional hook), nothing else.

## D38: The integrator's factory-branch merge right excludes factory/install (`factory_merge`)
`renderAuthority` always writes `"factory_merge": {"integrator": {"branches": ["factory/*"], "except": ["factory/install"], "paths": [".factory/"]}}` in the json block plus a section saying so; `validateAuthority` (code and schema `const`) rejects any other value; the key is optional, so older files still validate. The integrator brief says: never merge, cherry-pick or rebase `factory/install`; report it as a need for Patrick. Like `factory_commit` (D35) it is not a category; nothing mechanical stops a session from running `git merge` on it (the brief and the authority file are the guard).

## D39: tools/start-effort.mjs is "start an effort" as one script; the dry run reuses its pieces
Steps: the repo is resolved to its main checkout; effort names `adopt` and `install` are reserved (`RESERVED_NAME`); adoption is checked before anything is created (the ref `factory/<effort>` would start from, in ensureWorktree's order, must hold `.factory/profile-vN.yaml`, else `NOT_ADOPTED`); effort folder (README.md copied from `--readme`, briefs, sessions, status, issues, decisions.jsonl) and factory worktree (`--base`, default the gate); authority from `--grants`/`--grants-file` (K/L/M => `FORBIDDEN_GRANT`; a non-empty `orchestrator` grant => `ORCHESTRATOR_GRANT`, since the orchestrator manages only); an authority version with the same grants is reused, different grants write the next version (never an edit); the orchestrator brief (role section: read README, the grants), `sessions\<name>.parent` = patrick, `state.md` (orchestrator_id pending). Default name `<effort>-orch`. `--print` stops there and prints the command; otherwise the launch needs a README and trust (fails closed, exit 2), runs `claude --bg` from the main checkout (same flags and prompt charset as the dry run) and writes the id into state.md. A state.md whose id is not `pending` => `ALREADY_STARTED` (restarts follow the restart protocol). No `.factory` write, so no factory-config lease. dry-run.mjs now imports isTrusted, trust text, renderBrief, orchestratorVars, launchPrompt, launchArgs, launchedId and claude from it (behaviour unchanged).

## D40: Heartbeat hook merge
`--with-heartbeat` parses `.claude/settings.json` (invalid JSON or a non-object `hooks`/`hooks.PostToolUse` => `BAD_SETTINGS`, nothing written) and appends `{ "matcher": "*", "hooks": [{ "type": "command", "command": "node \"<factory>/tools/heartbeat.mjs\"" }] }` to `hooks.PostToolUse` unless a hook command already runs a `tools/heartbeat.mjs`, which is then pointed at this factory instead (never doubled). Every other key and hook is kept; when it changes, the file is rewritten as 2-space JSON (formatting of the original is not preserved). Forward slashes in a quoted path, so the command works from Git Bash, cmd and PowerShell. Only PostToolUse, as asked (D11's UserPromptSubmit turn marker is not installed).
