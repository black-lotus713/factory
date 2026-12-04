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
