> Version 1's build spec, kept as history. Version 2: [docs/v2.md](docs/v2.md) and D75 to D82 in [DECISIONS.md](DECISIONS.md).

# Factory — build spec (v1)

Save this file as `SPEC.md` at the root of the factory repo.

## What it is
A standalone, product-agnostic version of the orchestrated-sessions design in
`original-design.md` (evidence: `spike-2026-12-02-findings.md`).
An orchestrator session runs a dependency graph of issues as real background Claude Code
sessions; Patrick stays the decision-maker. The factory is applied to a working repo; it is not
part of any product.

First customer: a private app (a new repo, built through the factory after v1 is done).

## Source of truth
- `design.md` defines the mechanics: roles, principles, trust, messages, status files, leases,
  restart protocol, watchdog. Keep them unless this spec changes them.
- This spec wins where they conflict. The main change: everything project-specific becomes
  per-repo configuration (the repo profile).

## Hard constraints
- The original project's folder is read-only reference. Never write there, never change its CLAUDE.md, skills,
  settings or git state. Reading its skills for reference is fine.
- No paid services. No external calls beyond git and GitHub.
- Windows 10 first (PowerShell + Git Bash), as in the spike. Node for tooling.
- Keep it small. Prefer files + a few scripts over frameworks or services.

## Repo layout (target)
```
README.md                     what it is and how to try it (docs/v1.md: how to adopt a repo and start an effort)
SPEC.md                       this file
docs/design.md                design.md made generic
docs/spike-findings.md        copy of the spike findings (evidence, unchanged)
categories/base.md            the base categories (below)
schemas/                      status, profile, authority, decision, lease (JSON Schema)
tools/status.mjs              status helper (update/show; validate, atomic write, log line)
tools/heartbeat.mjs           PostToolUse hook writing the heartbeat file
tools/leases.mjs              machine-wide lease ledger (request/grant/release/revoke/reconcile)
tools/decisions.mjs           decisions file: record, look up by signature
tools/profile.mjs             validate a repo profile; render an authority file from it
tools/adopt.mjs               set up a working repo for the factory (calls the tuning skill)
tools/watchdog.ps1            scheduled-task watchdog for the orchestrator
briefs/                       launch-brief templates per role
skills/tune-categories/       the tuning skill (below)
skills/write-spec/, decompose/, write-plan/, worker-session/   generic orchestrated-mode versions
tests/                        the self-test (below)
```

## Base categories (fixed, generic)
Same letters and order as design.md §5.2, reworded without product names:
A local work in own worktree · B push own branch · C routine forge writes (PRs into non-main,
comments, State notes) · D merge into non-main when green (integrator) · E shared local test
resources under a lease · F rewrite own unshared branch · G cleanup from a list · H issue
lifecycle (close on merge; filing and editing issues stays Patrick's) · I baselines and ratchets ·
J promote to staging · K main, production, releases, prod data, env vars, secrets · L anything
external · M the rules (CLAUDE.md, settings, skills, profiles, authority files, the factory itself) ·
N write test data to staging.

K, L and M are Patrick-only, always. No profile or authority file can grant them to a session.
Base categories are never edited by tuning; a change to this list is a new factory version.

## Repo profile (per working repo)
File: `<repo>/.factory/profile.yaml`, versioned (`profile-v1.yaml`, `profile-v2.yaml`, never edited).
Holds:
- **bindings:** concrete actions in this repo → a base category, with scope
  (e.g. `deploy gate to Coolify app my-app-staging` → J, scope: that app only).
- **resources:** shared things that need leases (test DBs, ports, containers, staging), with kind
  (exclusive / counted + slots).
- **patrick_only:** concrete actions in K, L, M for this repo, listed so sessions recognise them.
- **checks:** the repo's test/build/e2e commands and which ones are `heavy`.
- Anything not bound is **unmapped** and fails closed: the session holds, never guesses.

Profiles change only through Patrick (category M). An authority file for an effort is rendered from
the current profile plus Patrick's per-effort grants, and is immutable per version, as in design.md.

## Tuning skill: `tune-categories`
First step whenever the factory is applied to a repo (`tools/adopt.mjs <repo>`), and again when
a growth event needs it.
1. Scan the repo: package scripts, CI, Dockerfiles/compose, deploy configs, env var names (never
   values), test setup, git remotes, external hosts in code.
2. Draft profile bindings, resources, patrick_only and checks.
3. Ask Patrick everything that isn't settled, as one batch, **until every item has a clear answer**
   (see "clear answer" below). Follow-up questions are allowed; guessing is not.
4. Record every answer in the decisions file, write `profile-vN.yaml`, and show Patrick a diff.

## Growth: event-triggered, asked until clear, never re-asked
- A session meeting an unmapped action writes a need of kind `unmapped_action` with an action
  **signature** (verb + target, normalised), what it was trying to do, and a proposed category.
  It sets `held_for_patrick` and ends its turn (design.md §5.3).
- The orchestrator first looks the signature up in the decisions file:
  - **Found:** apply the recorded answer without asking Patrick. If the answer grants something
    the session doesn't hold, the orchestrator still needs a new profile + authority version and
    resumes the session as a copy with the new grant (authority never arrives by message).
  - **Not found:** ask Patrick (batched with anything else pending), and keep asking until the
    answer is clear. Then record it, bump the profile, render the new authority version.
- **Clear answer** = allow or deny, the category, the scope (which targets), and the duration
  (this effort only, or permanent for the repo). Missing any of the four → ask a follow-up.
- Decisions file: `<repo>/.factory/decisions.jsonl` (repo-level, in git) — one line per answer:
  signature, question, answer, category, scope, duration, answered_by, answered_at, profile version.
  Effort-scoped answers expire with the effort but stay in the file as history.
- Growth only adds or narrows bindings. Nothing raises a category's authority on its own.

## Machine-wide leases (fixes a gap in design.md)
design.md keeps `leases.json` per effort, so two efforts on one machine can't see each other's
`heavy` slots. v1 keeps one ledger per machine: `<FACTORY_HOME>\machine\leases.json`, used by every
effort and every repo. Repo profiles declare resources; the machine ledger enforces them.

## Where state lives
`<FACTORY_HOME>` = an env var, default `C:\factory-home` (outside any git repo).
`<FACTORY_HOME>\efforts\<repo>\<effort>\` holds the effort files from design.md §10/§14
(README, state, decisions for the effort, briefs, sessions\*.parent, status\*).

## Out of scope for v1
Phone notifications beyond what the spike proved
(design.md §16). Hermes or GateRunner integration. Any UI.

## The check (build it first, commit it, don't edit it after)
`npm test` in the factory repo must pass, with no network and no real Claude sessions:
1. **Status helper:** rejects invalid snapshots; writes atomically (a killed write never leaves a
   half file); every change appends one log line; answered needs move to the log with `answered_by`.
2. **Leases:** 20 concurrent requests for a 2-slot `heavy` lease from 3 fake efforts never exceed
   2 holders; exclusive leases never double-grant; a stale holder is revoked and logged.
3. **Decisions:** the same signature is never asked twice; an unclear answer (missing any of the
   four parts) is rejected and produces a follow-up question.
4. **Profiles:** unmapped actions resolve to "hold"; a profile or authority file granting K, L or M
   to a session fails validation; editing an existing `-vN` file is detected and fails.
5. **Tuning:** on `tests/fixtures/sample-repo` (a tiny Node app with a staging deploy script, a
   Postgres compose service and one external host) with a scripted answers file, adopt produces a
   profile that binds the deploy to J, the database to an E lease, the external host to L, and
   asks a follow-up for a deliberately vague scripted answer.

Plus `npm run dry-run` (manual, uses real Claude sessions; costs money, so Patrick runs it):
an orchestrator on the sample repo runs 2 trivial independent issues in parallel to
`ready_for_integration`, the integrator merges both into the gate, and a restart of the
orchestrator mid-run rebuilds state from files. Pass criteria are printed by the script.

Forbidden: editing tests after committing them, mocking the module under test, weakening the
K/L/M rule to make a test pass, special-casing fixture names.
