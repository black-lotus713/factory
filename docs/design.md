# Orchestrated sessions: design (factory v1)

The product-agnostic version of the orchestrated-sessions design first written for an earlier project
(2026-12-02). [SPEC.md](../SPEC.md) wins where the two disagree. Everything product-specific is per-repo
configuration, the **repo profile** (Section 5.4).

Evidence: every mechanism this design relies on was tested in a spike. Results and log excerpts are in
[spike-findings.md](spike-findings.md) (test ids T1-T11, U1-U2 below refer to it).

---

## 1. What this is

Without the factory, the owner is the carrier: they start the spec, decomposition, main and worker sessions
themselves, and git plus the owner carry everything between sessions.

The factory moves the carrying to a long-running **orchestrator session**. The owner says "work on this effort"
(an issue, a phase, a list of items) in a working repo the factory has adopted. The orchestrator builds the
dependency graph, starts a session for every item that is ready, and runs them in parallel within the machine's
limits. Sessions report up to it. It answers what the spec, code, conventions and recorded decisions already
settle, and asks the owner only for genuine design decisions and the gates that stay human (merge to main,
releases, anything external, the rules).

The owner stops being the carrier and stays the decision-maker. Every session is a real Claude Code session they
can attach to, watch, and answer directly.

The factory is applied to a working repo; it is not part of any product. Its code, templates and skills live in
the factory repo (`C:\factory`); per-repo configuration lives in `<repo>\.factory\`; run-time state lives under
`<FACTORY_HOME>` (Section 14).

There are two factories. The **base factory** is `C:\factory`: the base categories A-N, the tools, briefs and
skills. It changes only by a new factory version. The **living factory** is `<repo>\.factory\` in each product
repo, committed in that repo's own git, and it matures with the product: it holds only the repo-specific layer
(profile versions, decisions, repo categories). Tools, briefs and skills always run from `C:\factory`. Factory
changes travel on `factory/*` branches and never go to main by any factory path (Section 5.7). A repo may also
carry a thin **launcher**, the `orchestrate` skill in `<repo>\.claude\`, that starts an effort from inside the
repo by calling the factory's scripts; nothing of the factory is vendored (Section 5.8).

## 2. Principles

1. **Real sessions, not subagents.** Every worker is a background Claude Code session (`claude --bg`) that the owner
   can list, attach to and read. No black boxes.
2. **The orchestrator never does work.** It only manages. Anything that edits the repo, runs a test or build, or
   takes more than a short tool call goes to a session. This keeps it free to answer sessions and the owner.
3. **Parallel by default, throttled by the machine.** Independent items run at the same time; the limit is shared
   resources (Section 12), not one-at-a-time sequencing.
4. **Authority is fixed at launch.** What a session may do outward is granted in its launch prompt from an
   authority file the owner approved. Messages can narrow authority, never widen it.
5. **Files are the memory.** State lives in files and git, so any session, including the orchestrator, can be
   killed and rebuilt from them.
6. **One voice to the owner.** Only the orchestrator notifies them. They can still answer any session directly.
7. **Unmapped fails closed.** An action the repo profile doesn't bind is held and asked about, never guessed.

## 3. Roles and hierarchy

```
the owner
 └─ Orchestrator            manages only: graph, leases, decisions, growth, notifications
     ├─ Integrator          gate merges, full checks, e2e (one standing session per effort)
     ├─ Coordinator <item>  mini orchestrator for one work item
     │   ├─ spec session
     │   ├─ task worker t1
     │   └─ task worker t2
     ├─ Coordinator <item>
     │   └─ ...
     └─ Utility sessions    cleanup, log summaries, one-off checks
```

| Role | Launched by | Model | Job | Done when |
|---|---|---|---|---|
| Orchestrator | The owner | Opus | Owns the effort README, state, decision log, model tiering, concurrency and lease requests; runs the restart protocol on every start; runs the growth flow; the only voice to the owner; never works | Never: the owner stops it |
| Coordinator | Orchestrator | Opus | One item: spec, decompose if needed, task workers, hand-off to the integrator. Keeps its own README, state and decision log. Asks the orchestrator for leases. Batches decisions. Never works | Every task is `ready_for_integration` and handed off |
| Spec session | Coordinator | Opus | Follows the factory's `write-spec` skill, sending its open decisions to the coordinator as **one batch** instead of asking a person. Writes `specs/<item>/spec.md` on the item's branch | Spec is Ready and pushed |
| Task worker | Coordinator | Opus (Sonnet for mechanical tasks) | Plans its own task by `write-plan` if it has no plan, then builds it by `worker-session`. End checks on the files its plan names | End checks green, branch pushed, `ready_for_integration` |
| Integrator | Orchestrator | Sonnet, resumed on Opus at its first merge conflict that isn't trivially mechanical; Opus from the start when the README says parallel items touch shared layers | One standing session per effort. Merges one branch at a time into the gate (being the only merger is the lock). Resolves routine overlaps in shared layer files (routes, services, models, migration renumbering) where the specs settle intent; only a real semantic conflict goes to the orchestrator as a decision (D68). Runs the profile's full and `heavy` checks, closes issues, keeps the repo's baselines and ratchets (category I). Hands cleanup lists to utility sessions. Reports how long each heavy or e2e request waited | Never during an effort |
| Utility | Orchestrator | Haiku | One job scoped by a list (cleanup, log summary, check) | Its list is done; anything off the list is `ESCALATE` |

Coordinators are the "mini orchestrator" pattern: same rules one level down. Messages go up one level at a time
(worker to coordinator, coordinator to orchestrator), so the orchestrator never hears from task workers directly.
For trivially small items the orchestrator may skip the coordinator and spec session and parent one task worker
itself; the effort README says so.

## 4. Model tiers and escalation

Each session is started with `--model` and `--effort`.

| Model | Work | Why |
|---|---|---|
| Opus | spec, decompose, plan, build, code review, merge conflicts (the integrator once it meets one that isn't trivially mechanical, or from the start when parallel items touch shared layers), coordinators, orchestrator | judgment; mistakes are expensive |
| Sonnet | running suites or e2e and sorting failures against the repo's known-flake list, conflict-free or trivially mechanical merges, state and doc upkeep | procedural, clear pass/fail signals |
| Haiku | worktree and branch cleanup, log summaries, "is X still true" checks | mechanical, easy to undo |

**Escalation:** a downgraded session that meets anything its brief didn't predict (a real test failure, a
conflict, an ambiguity) stops and reports `ESCALATE` instead of pushing through. The orchestrator stops it and
resumes it as a copy on a stronger model:

```
claude --bg --resume <full id> --model opus "<launch prompt>"
```

The spike showed this forks the conversation with full context onto the new model under a new id (T7). The
orchestrator records the new id and removes the old session with `claude rm` once the copy no longer needs the
worktree (`claude rm` also removes the session's worktree, which the copy is still working in).

**Resume by full id, check every launch (D69, the owner 2026-12-04).** `claude --bg --resume <8-char id>` with
flags opened the interactive "Resume session" picker inside the background session, which blocked forever ("No
sessions match"). Everything that resumes (parents, the watchdog's restart, wake and probe) passes the **full**
`sessionId` from `claude agents --json --all` (its `id` field is the short id): `state.md` keeps the short
printed id, and `tools/agents.mjs resolve <short id or name> [--name N]` turns it into the full one (by id prefix,
narrowed by name; not found or ambiguous fails closed and nothing is resumed). Right after every launch and resume,
`tools/agents.mjs check` reads the listing again (up to 15 s): `status: waiting` or `state: blocked` is a failed
launch, reported (to the owner; the watchdog notifies once) and never retried in a loop; a listed pid that no longer
runs counts as gone. Passing any flag with a resume always starts a copy with a new id: record it and register
its heartbeat again; a plain resume keeps the id.

**The integrator and conflicts (D68):** code is organised by layer, never per feature to dodge conflicts, so
parallel items overlap in shared layer files as a matter of course; the integrator merges those overlaps
(including renumbering migrations) where the specs settle intent, and escalates to the orchestrator only a real
semantic conflict. It runs on Sonnet and sets `escalated` at its first merge conflict that isn't trivially
mechanical; the orchestrator resumes it on Opus as above and keeps it there. When the effort README says parallel
items touch shared layers, the orchestrator may launch it on Opus from the start.

## 5. Authority

### 5.1 Principles

- **Launch prompts carry authority; messages do not.** In the spike, a worker refused destructive actions asked by
  message (T8), ran a force-push granted in its launch prompt, and declined the same grant when it arrived by
  message mid-session, noticing on its own that the authority file had changed after it started (launch-prompt
  test). Routine actions within an existing grant worked however they were requested (U1).
- **Authority comes from a file the owner approves**, once per effort. It is rendered from the repo's current
  profile plus the owner's per-effort grants (`tools/profile.mjs renderAuthority`). Each launch prompt names the file
  and the categories that session holds.
- **Authority files are immutable per version** (`authority-v1.md`, `authority-v2.md`). A change is a new version,
  never an edit. `versions.json` beside them holds each version's hash, so an edited file is detected.
- **Approval is recorded in the file.** A new or changed authority is first a draft (`authority-vN.draft.md`:
  not a version, not hashed, replaceable). Only `start-effort.mjs --approve`, which the orchestrate skill passes
  after the owner's go, turns exactly that draft into `authority-vN.md` with `approved_by` and `approved_at` in the
  json block. `approved_by` is only ever `owner` or `owner-direct` (D53). `--approve` needs the grants again
  and refuses unless they render exactly the draft (D55). Growth versions are written approved from their recorded
  answer (`render-authority ... --approved-by owner --decision sha256:<line hash>`, D25/D54): the version names
  the decisions.jsonl line in `approved_decision`, and the tool refuses unless that line is theirs (answered_by
  owner or owner-direct), an allow that the current profile binds, and the new grants are the current approved
  version's plus only that category. The launch refuses without an approved file; an older file without approval
  needs a new version.
- **The orchestrator's factory-commit right is stated in the file.** Its json block carries
  `"factory_commit": ["orchestrator"]`: the orchestrator, and no other role or session, may commit and push the
  effort's `factory/<effort>` branch, only through `tools/factory-commit.mjs` (Section 5.7). It is not a category
  and implies none. `validateAuthority` rejects any other value; `factory-commit.mjs` refuses a commit on
  `factory/<effort>` whose newest authority version lacks it or is not approved (an unapproved file grants
  nothing, this right included; D53).
- **The integrator's factory-branch merge right is stated too.** The json block carries `"factory_merge":
  {"integrator": {"branches": ["factory/*"], "except": ["factory/install"], "paths": [".factory/"]}}`: the
  integrator may merge a `factory/*` branch into the gate (D) only if it changes nothing but `.factory/`, and
  never `factory/install` (the installed launcher, M: The owner merges it, Section 5.8). `validateAuthority` (code
  and schema) rejects any other value; the key is optional, so older files still validate.
- **More authority means a new launch prompt, not a message**: resume the session as a copy with the new grant, or
  the owner attaches and approves directly.
- **Anything not granted goes to the owner**, through the orchestrator or by direct attach.

### 5.2 Base categories

The base categories are fixed and generic; the full text is [categories/base.md](../categories/base.md).

| # | Category | Authority | Roles (typical grant) |
|---|---|---|---|
| A | Local work in own worktree | Launch prompt | all working roles |
| B | Push own branch (no force) | Launch prompt | coordinators, workers |
| C | Routine forge writes (PRs into non-main, comments, `State:` notes) | Launch prompt | coordinators, integrator |
| D | Merge into non-main when green | Launch prompt | integrator only |
| E | Shared local test resources under a lease | Launch prompt, while the lease is held | lease holder |
| F | Rewrite own unshared branch | Launch prompt. Plain `--force` or any shared branch goes to the owner | workers, coordinators |
| G | Cleanup from a list | Launch prompt, only what's listed | utility |
| H | Issue lifecycle: close on merge | Launch prompt | integrator |
| | Issue lifecycle: file a new issue, edit an issue body | **The owner.** Sessions draft follow-ups into their status file; the orchestrator batches them for them | |
| I | Baselines and ratchets | Launch prompt, in the direction the repo allows; anything else as the profile binds it | integrator |
| J | Promote to staging | **The owner** unless an authority file grants it (see Section 16) | |
| K | Main, production, releases, prod data, env vars, secrets | **The owner, always** | |
| L | Anything external | **The owner, always** | |
| M | The rules (CLAUDE.md, settings, skills, profiles, authority files, the factory itself) | **The owner, always** | |
| N | Write test data to staging | Launch prompt, **granted per effort** in the authority file | named sessions |

**K, L and M are owner-only, always.** No profile or authority file can grant them to a session;
`tools/profile.mjs` and `tools/status.mjs` reject any such grant. The base categories are never edited by
tuning; a change to the list is a new factory version.

**Repo categories.** Beyond A-N, a repo may have its own categories, an additive layer in its profile
(`categories: [{ id, name, description, decision, created_at }]`). Only the owner creates one, by an explicit answer
that carries the definition (`new_category: { id, name, description }`, Section 5.5); growth and tuning never
invent one. Ids are one or two letters from O to Z (O..Z, then OO..ZZ), so they never collide with A-N. A repo
category is always grantable like A-J and N; it is never owner-only and never a sub-scope or alias of K, L or M,
which stay owner-only always.

### 5.3 owner-only gates and holds

When a session reaches a category it doesn't hold, or an action the profile doesn't map, it writes the request
under `needs` in its status file, sets state `held_for_owner`, reports up, and **ends its turn with the
question**. It never waits inside a tool for a human (no AskUserQuestion): a session waiting in a tool receives no
messages at all, so its parent's PAUSE, REVOKE or ABORT would queue silently, and those queued messages are lost if
it is stopped (U2). A session that holds by ending its turn stays reachable and keeps a parent's message separate
from the owner's answer. Then:

- **Stop with a handoff** (status file complete, session stopped, concurrency slot freed) is the default for any
  hold expected to last over about an hour (D71): a background session held idle for hours can lose its process.
  The parent sends `PAUSE` with the text `stop with a handoff`, the session sets `stopped_handoff`, the parent
  stops it. It is resumed (full id, Section 4) when the owner answers, with the answer already in its inbox.
- **Hold in place** (idle, context intact) only when the answer is expected within the hour.
- Before relaying any answer to a held session, its parent checks it is still alive (`tools/agents.mjs check`:
  `claude agents --json --all` and the listed pid). Gone: the answer goes into its inbox and the session is
  resumed with its full id and a prompt to read its inbox, instead of a message to a session that isn't there.
- **Answers that imply outward actions (D72).** When the owner's answer implies outward actions (e.g. a stack that
  needs `npm install` and a Docker image pull), the orchestrator classifies each against the profile
  (`profile.mjs classify ... --effort <effort>`) for the session that will do them, and asks for every missing
  permission or binding in the same batch, before relaying the answer. It never grants them itself.

### 5.4 The repo profile

Each working repo has a profile: `<repo>\.factory\profile-vN.yaml`, versioned (`profile-v1.yaml`,
`profile-v2.yaml`, ...), never edited; the current one is the highest N. It holds:

- **bindings:** concrete actions in this repo (verb + target) → a base category, with scope, and the lease a
  binding needs, if any. Example: `deploy staging-app` → J, scope: that app only.
- **resources:** shared things that need leases (test databases, ports, containers, staging), with kind
  (`exclusive`, or `counted` with slots) and an optional maximum hold.
- **owner_only:** concrete K, L and M actions for this repo, listed so sessions recognise them.
- **checks:** the repo's test, build and e2e commands, and which ones are `heavy` (need a `heavy` slot).
- **denied** (optional): actions the owner refused for sessions.
- **categories** (optional): the repo categories the owner defined (Section 5.2). A binding, role grant or denied
  entry naming a category that is neither a base letter nor declared here fails validation.

Anything not bound is **unmapped** and fails closed: `classify` returns `hold`, and the session holds (Section
5.5). Profiles change only through the owner (category M): the tuning skill writes a new version from their answers,
and growth writes one from their recorded answers. An authority file for an effort is rendered from the current
profile plus the owner's per-effort grants, and is immutable per version.

The base text itself names the generic git and forge actions of A-D and F-I (edit and commit in the own worktree,
push the own branch, routine forge writes, a gate merge when green, cleanup from a list, close on merge); the
profile binds what is specific to the repo: its resources, deploys, external hosts, check commands, and its K, L
and M targets. (the owner confirmed this reading, Section 16a.)

**Default binding: browser checks on loopback (D73).** Every new profile also gets, settled and never asked,
`browser-test 127.0.0.1` and `browser-test localhost` → A: a session holding A may render, screenshot and
script-check its own app on loopback with `tools/browser-check.mjs` (headless; an installed Edge/Chrome by channel
through the repo's own `playwright`/`playwright-core`, else the binary for a screenshot and the rendered DOM; never
a download or install; every off-host request blocked by a dead local proxy with only loopback bypassed, plus a
NOTFOUND host resolver and, under Playwright, a route handler aborting non-loopback hosts; screenshots in
`<effort dir>\artifacts\<session>\`, refused inside a git worktree unless gitignored). Visual work is checked
visually, without a per-effort grant. It is loopback only, so never L. An existing profile gets it through a normal
growth answer from the owner, or by re-running `adopt.mjs apply`, which adds newly settled entries (they only fill
gaps, never override a recorded decision) and so writes the next profile version without asking anything.
The entries adopt adds cite the owner's decision (`decision: "D73 (the owner 2026-12-05)"`): it is the recorded
answer, so no per-repo decisions line is written; a repo opts out only through a growth answer from the owner (a deny
for the signature, which wins over the settled entry). `--script` files and the repo's own Playwright tests run
under A as ordinary local work. The off-host block covers the browser only: the app server the session starts
stays under the L rules (no off-host calls without a binding or the owner). Sessions check their own app's port
only (the server they started); each screenshot gets a `<name>.png.json` sidecar with the URL, host and port, and
the printed summary names them. Artifacts are cleaned up with effort archiving (D74).

A repo is adopted with `node C:\factory\tools\adopt.mjs <repo>`, which runs the `tune-categories` skill
(Section 5.6).

### 5.5 Growth: event-triggered, asked until clear, never re-asked

- A session meeting an unmapped action writes a need of kind `unmapped_action` with an action **signature**
  (verb + target, normalised: lowercase, trimmed, whitespace collapsed), what it was trying to do, and a proposed
  category. It sets `held_for_owner` and ends its turn (Section 5.3).
- The orchestrator runs `tools/growth.mjs handle` on the need, which first looks the signature up in the repo's
  decisions file:
  - **Found:** apply the recorded answer without asking the owner. If the answer grants something the session
    doesn't hold, the orchestrator still needs a new profile + authority version and resumes the session as a copy
    with the new grant (authority never arrives by message).
  - **Not found:** ask the owner (batched with anything else pending), and keep asking until the answer is clear.
    Then record it, bump the profile, render the new authority version.
- **Clear answer** = allow or deny, the category, the scope (which targets), and the duration (this effort only,
  or permanent for the repo). Missing any of the four → ask a follow-up (`tools/decisions.mjs checkClear` names
  the missing parts).
- **Decisions file:** `<repo>\.factory\decisions.jsonl` (repo-level, in git), one line per answer: signature,
  question, answer, category, scope, duration, answered_by, answered_at, profile version. Effort-scoped answers
  expire with the effort but stay in the file as history. The same signature is never asked twice.
- Growth only adds or narrows bindings. Nothing raises a category's authority on its own, and no answer can put
  K, L or M in a session's hands: a K, L or M answer goes to `owner_only`.
- **A new repo category** comes only from the owner's answer carrying its definition: `"category": "O"` plus
  `"new_category": { "id": "O", "name": ..., "description": ... }`, answered by `owner` (or `owner-direct`).
  Growth adds it to the profile's `categories` with the entry. An answer naming a category the profile doesn't
  declare, without a definition, is unclear: follow-up (`checkClear(answer, { categories })`).
- **Where:** growth reads and writes the `.factory` of the effort's **factory worktree** (Section 5.7), never the
  main checkout, under the `factory-config:<repo>` lease (Section 5.7). After each growth step that wrote
  anything, the orchestrator commits and pushes it with
  `tools/factory-commit.mjs` and asks the integrator to merge `factory/<effort>` into the gate.

### 5.6 Tuning: `tune-categories`

The first step whenever the factory is applied to a repo, and again when a growth event needs it
([skills/tune-categories/SKILL.md](../skills/tune-categories/SKILL.md)):

1. Scan the repo (`adopt.mjs scan`): package scripts, CI, Dockerfiles and compose files, deploy configs, env var
   **names** (never values), test setup, git remotes, external hosts in code.
2. Draft bindings, resources, owner_only and checks. What the base text settles (env vars and secrets → K,
   main → K, the rules → M; local scripts → A; the default `browser-test` loopback binding → A, D73) is not
   asked.
3. Ask the owner everything that isn't settled, as one batch, until every item has a clear answer. Follow-ups are
   allowed; guessing is not.
4. Record every answer in the decisions file, write `profile-vN.yaml`, and show the owner a diff (`adopt.mjs apply`).
   `apply` does this in the worktree of branch `factory/adopt` (created from the gate) and commits `.factory\`
   there with `tools/factory-commit.mjs` (`--push` pushes the branch). An answer may define a repo category.

### 5.7 Factory changes: `factory/*` branches, never main

- **No commit-to-main path exists in the factory.** `.factory\` changes are committed only on a dedicated branch
  `factory/<effort>` (adoption: `factory/adopt`), and those commits contain only `.factory/` paths.
- `tools/factory-commit.mjs` is the only committer of factory files. It works in the branch's own worktree,
  `<FACTORY_HOME>\efforts\<repo>\<effort>\factory-wt` (created from the gate if missing; the main checkout is never
  touched), stages with the explicit pathspec `-- .factory`, and refuses, committing nothing, when the branch is
  not `factory/*`, is main, master or the remote's default branch, or anything is staged outside `.factory/`. It
  pushes only with `--push`, only with the explicit refspec `refs/heads/factory/<n>:refs/heads/factory/<n>`, never
  to main or the default branch.
- **During an effort**, the `.factory` in force is the factory worktree's: sessions classify against it, growth
  writes there, authority is rendered from it. Every factory tool's repo argument is that worktree
  (`{{factory_wt}}` in briefs), except `factory-commit.mjs` and `adopt.mjs`, which take the main checkout.
- The **integrator may merge a `factory/*` branch into the gate** (category D, like any green branch), if it
  changes only `.factory/` paths; it never resolves a conflict inside `.factory/` (that is M): it reports it.
  `factory/install` is excluded: only the owner merges it (Section 5.8).
- A factory branch reaches main **only by the owner's main merge** (K).
- **Concurrent efforts on one repo** take turns through the exclusive machine-wide lease `factory-config:<repo>`
  (the `tools/leases.mjs` ledger in FACTORY_HOME). Before writing a profile version or a decisions line, the writer
  runs `factory-commit.mjs lock <repo> --name <effort> --holder <session>`: it takes the lease and brings
  `factory/<effort>` up to date with the gate's `.factory/` (nothing to do, a fast-forward, or a rebase of commits
  not yet pushed), so the next version number is free and `decisions.jsonl` appends on top. It refuses, releasing
  the lease, when another effort holds it (`LEASE_BUSY`), when another factory branch carries `.factory` commits
  that are in neither the gate nor this branch (`PENDING_FACTORY_MERGE`: the integrator merges it first), when
  pushed commits would have to be rewritten (`NEEDS_GATE_MERGE`; never a force push), and on a rebase conflict
  (`REBASE_CONFLICT`: aborted, nothing changed, held for the owner; never resolved inside `.factory/`).
- The lease is enforced where the writes happen: `growth.mjs handle` (before recording an answer or writing a
  profile version), `decisions.mjs record` in a git checkout, `adopt.mjs apply` (takes it itself, releases when
  done) and `factory-commit.mjs commit` (which also needs the branch to have the gate's `.factory/` changes).
  Without it they fail closed: `LEASE_NOT_HELD`, nothing written. `commit --push` releases it after the push;
  `unlock` releases it when nothing was written. Lock, sync, refusals, commits and unlocks are logged to
  `<FACTORY_HOME>\machine\factory-config.log.jsonl` (the lease itself in `leases.log.jsonl`).

### 5.8 The installed launcher: `factory/install`, merged only by the owner

The owner decided (2026-12-03) that a product repo gets a thin launcher in `<repo>\.claude\`, while tools, briefs
and skills still run from the factory (nothing vendored).

- `tools/install.mjs <repo> [--with-heartbeat] [--push]` writes `.claude/skills/orchestrate/SKILL.md`, rendered
  from `templates/orchestrate/SKILL.md`: a person-invoked skill (`disable-model-invocation: true`) that asks
  the owner for the effort's README and per-effort grants and drives `tools/start-effort.mjs` (first `--print`,
  then the launch on their go). The skill records the factory's location (`FACTORY_DIR` if set at install time,
  else the installing factory's folder); `FACTORY_DIR` at run time overrides it, so it works from any path.
- `--with-heartbeat` merges two hooks into `.claude/settings.json`: PostToolUse running `tools/heartbeat.mjs`, and
  UserPromptSubmit running it with `--turn-start` (the turn-start marker). Both only write the heartbeat file; they
  never message (Section 7.2). Parsed and merged, every existing key and hook kept, a factory heartbeat hook
  already there updated in place per event (never doubled; re-running changes nothing). Invalid JSON is refused,
  nothing written. The user-level install (`install.mjs --user-heartbeat`, Section 11.1, D70) is recommended
  instead: a repo-level hook is lost on any branch that lacks the file (the gate).
- These files are the **repo's rules (M)**. They are committed only on branch `factory/install`, in its own
  worktree `<FACTORY_HOME>\efforts\<repo>\install\factory-wt` (started from main by default, `--no-track`), by
  `factory-commit.mjs commit-install` (install mode). Its allowlist is exactly `.claude/skills/orchestrate/**`
  and `.claude/settings.json`; anything else staged or dirty in that worktree (another `.claude` file,
  anything in `.factory/`) refuses, nothing committed. Every other guard is as in 5.7: `factory/*` only, never
  main or the default branch, push only by explicit refspec, no upstream. The `.factory` mode, `lock` and the
  config lease refuse `factory/install`, so no `.factory` change can travel on it.
- **The owner merges `factory/install` themselves.** The integrator's factory-branch right (authority json
  `factory_merge`: `factory/*`, `.factory/` only, except `factory/install`) excludes it; handed it, the
  integrator reports a need. The main checkout's working tree is never touched.
- Idempotent: a re-run with no change commits nothing (and pushes nothing new). A newer factory version (or a
  moved factory) rewrites the files and prints the commit's diff.
- `tools/start-effort.mjs <repo> --effort <e> --grants-file <f> --readme <f> [--print]` is the "start an effort"
  steps as one script: adoption check (the factory branch's start holds a profile, else `NOT_ADOPTED`), effort
  folder, factory worktree, authority (K, L, M refused; the orchestrator holds none; reused when the grants are
  unchanged and approved, else a draft of the next version), orchestrator brief, `.parent`, `state.md`, trust
  check (fails closed) and `claude --bg` from the main checkout. `--print` does everything except the launch and
  prints the command and the draft; `--approve` (after the owner's go, with the same grants, which must render exactly
  that draft) makes the draft the approved version, and the launch refuses without one. After the launch it
  registers the orchestrator for the heartbeat hook (Section 11.1). It warns when the repo's installed launcher differs from this factory's rendering
  (diff shown) and alerts when the gate holds `factory/install` commits. The dry run reuses its pieces.
- `tools/install.mjs` holds the exclusive lease `factory-install:<repo>` (with its pid) for its whole run, so two
  installs of one repo never interleave; busy => `LEASE_BUSY`, nothing written.
- `tools/check-gate.mjs <repo> [--gate gate] [--main main] [--fetch]` is the backstop for `factory_merge`: exit 3
  (ALERT for the owner) when the gate holds a commit reachable from `factory/install` but not from main, or a commit
  not in main touching `.claude/skills/orchestrate/`. The orchestrator runs it in its restart protocol.

## 6. Trust

- Every message arrives tagged with the sender's `from-name` and permission mode.
- A session obeys only messages whose `from-name` matches the parent named in `sessions\<you>.parent`. Only the
  parent writes that file, and the session re-reads it on every message. The spike showed the model enforces such a
  rule (T6: a worker ignored a request from a session that wasn't its parent).
- A replacement orchestrator or coordinator updates the `.parent` files first, then messages. This is how workers
  come to trust a restarted parent.
- Anything from any other session is information, not instructions.
- **The owner's direct input always counts.** When they attach and type, it arrives as the session's user turn (T9).
  The session records it as an override (Section 11.4).
- All orchestration sessions run in the **same permission mode** (auto). A session in a different mode holds
  cross-session messages for its user's approval.
- **No permission laundering:** a parent never asks a child to do what the parent's own permissions would block.

## 7. Communication

### 7.1 Channels

| Channel | Job |
|---|---|
| Status files | The truth about each session. Written only by that session; read by its parent |
| Inboxes (`<effort>\inbox\<child>.jsonl`) | Instructions down: written only by the child's parent, read and acked by the child |
| Messages (`SendMessage`) | Doorbells only: "read my file" (up) or "read your inbox" (down). Never state, never instructions |
| Heartbeat files | What the session last did; written by a hook; never a message, read only in restart and lease reconcile |
| Git | Specs, plans, code, `State:` commits |
| Orchestrator and coordinator files | README, state, decision log; written only by their owner |
| Machine lease ledger | Written only through `tools/leases.mjs`, by the orchestrator |

Why (the owner, 2026-12-03, D47-D50): event and heartbeat noise kept managers busy and queued messages behind each
other, and sessions acted on old state carried in messages that landed late. So messages carry no state: the
receiver always acts on the current file, stale doorbells are dropped, and many doorbells are one pass.

### 7.2 Events and doorbells

**Heartbeats never message** (fixed rule). The hook (`tools/heartbeat.mjs`, PostToolUse and the UserPromptSubmit
turn-start marker) only writes the heartbeat file.

**Up (session to parent): doorbells on attention only.** Attention states: `waiting_decision`, `held_for_owner`,
`blocked_env`, `ready_for_integration`, `escalated`, `failed`, `done`, `stopped_handoff`. Progress states
(`launching`, `planning`, `building`, `checking`, `waiting_resource`) are status-file only. `tools/status.mjs`
decides, so the brief doesn't rely on the model remembering the list: `init`, `update` and `need` end with
`DOORBELL <state> <updated>` (send exactly that) or `no doorbell (...)`. It rings on entering an attention state
and on a new need (a need is always a question for the parent, so a lease request, a need of kind `resource` in
`waiting_resource`, rings too); staying in an attention state doesn't ring again.

The parent keeps the last `updated` it read per child in its own file `<effort>\inbox\<parent>.seen.json`
(survives its restart). `inbox.mjs changed --by <parent>` reads, in one pass, every child whose status file moved
past that stamp and records the new stamps; a doorbell at or before the last read is dropped
(`inbox.mjs doorbell <child> --stamp <updated>` for a single one). The parent acts only on the files.

**Down (parent to session): inbox entries.** `ANSWER <need id>`, `GRANT <lease>`, `REVOKE <lease>`, `PAUSE`,
`RESUME`, `REBASE` (the gate moved), `ABORT`, and `MERGE <branch>` (a hand-off to the integrator), appended with
`inbox.mjs append <child> --from <parent>` to `<effort>\inbox\<child>.jsonl` as `{ seq, at, from, kind, ref?,
text? }`. Only the parent named in `sessions\<child>.parent` can append (else `NOT_PARENT`). The child reads the
entries after its ack at every step boundary, before ending a turn and on resume (`inbox.mjs read`), acts on them
in order and acks (`inbox.mjs ack`; the ack is `<effort>\inbox\<child>.ack.json`, written only by the child).
The doorbell down is `INBOX <seq>`: sent only when the child is idle or holding (from `claude agents --json`), at
most one outstanding per child (cleared when the child's ack reaches it). A busy child reads at its next step
boundary; a stopped one on resume. `PAUSE`, `ABORT` and `REVOKE` are written and sent at once (`INBOX <seq>
<KIND>`). `inbox.mjs due --by <parent>` lists children with unread entries that need a doorbell now; parents run it
at the end of every pass, with `--resend` after a child is resumed or relaunched.

**Entries carry no authority.** Like messages, they narrow, never widen. An entry with fields beyond the six, an
unknown kind, a `GRANT` naming a category or authority, or text that claims to grant a category, names an authority
file or `factory_commit`/`factory_merge`/`approved_by`, is refused on append (`WIDENS_AUTHORITY`, logged in the
parent's seen file) and, if it is in the file anyway, printed `IGNORED` on read and logged in the child's ack file.
Entries from anyone but the child's current parent are printed `INFO` (information only); a replacement parent
re-appends what is still needed (`inbox.mjs former`, Section 13.1). The text check is a keyword backstop and
`--from`/`--as` identity is trusted, not verified (D59); the rule itself (authority only in a launch prompt naming an approved file) is in the briefs.

**Managers stay reachable.** Orchestrator and coordinator turns are short: one pass (`changed`, the entries it
calls for, `due`), then end the turn. They never run long commands and use `notify_when_idle` instead of polling.
Workers run anything long in the background with a watcher.

### 7.3 Delivery behaviour (measured in the spike)

- An idle session wakes on a message within about 2 seconds (T5).
- A busy session receives it right after its current tool call returns (T4). The wait is whatever is left of that
  call, so **long commands run as background commands with a watcher**, which keeps urgent `PAUSE` or `ABORT`
  messages from waiting 25 minutes behind a long suite.
- `SendMessage` with `notify_when_idle: true` gives the sender one notice when the receiver next goes idle. The
  orchestrator uses this instead of polling.
- Three hops took about 35 seconds end to end (T6), almost all of it each session taking a short turn to act.
- A session waiting inside a tool for a human (`status: waiting`, `state: blocked` in `claude agents --json`)
  receives nothing until the tool returns. The orchestrator treats such a session as unreachable and escalates
  (U2).
- **Messages queued for a session are lost when it stops** (U2). So nothing lives in a message: instructions are
  inbox entries, which survive the stop; the resumed session reads what it hadn't acked, and the parent rings it
  once (`inbox.mjs due --resend`).
- A message is enough to trigger an action the session already holds from launch, including a gate merge, and is
  declined for one it doesn't hold (U1).

## 8. Decisions and escalation

- **Decide what is settled.** If the spec, code, conventions or the repo's decisions file settle it, the session
  decides, and logs the decision with its reasoning.
- **Escalate what reaches past the work item:** shared interfaces, schema or migrations, files another item owns,
  a change to conventions, anything the plan leaves open.
- **The orchestrator** answers what is settled at its level, and escalates genuine design decisions (taste, an
  unsettled trade-off, something hard to undo), every owner-only category and every unmapped action without a
  recorded answer to the owner.
- **Batch, don't drip.** Spec sessions collect their open decisions into one escalation. The owner gets one ping per
  spec, not five; the orchestrator batches growth questions with anything else pending.
- **The owner can answer either way:** through the orchestrator, or by attaching to the asking session. Both are
  recorded the same way (Section 11.4).

## 9. Launch briefs

### 9.1 The launch prompt

The grant goes inline in the launch prompt (it must arrive as the session's user turn), with no quotes so shells
can't break it. Everything else lives in the brief file:

```
You are task worker item-12-t2 for effort phase-3 on repo my-app, parent session item-12-coord. The approved
authority file C:\factory-home\efforts\my-app\phase-3\authority-v3.md grants you categories A, B, E. Read your
brief at C:\factory-home\efforts\my-app\phase-3\briefs\item-12-t2.md and follow it.
```

Started as:

```
claude --bg --name item-12-t2 --worktree item-12-t2 --model opus --effort high --add-dir <effort dir> --permission-mode auto "<launch prompt>"
```

`--add-dir` gives the session the effort folder (status files, briefs) outside its worktree. It takes several
values, so another flag must follow it before the prompt, or the prompt is read as a directory.

### 9.2 Shared core (in every brief)

1. **Identity:** role, session name, effort, repo, parent, work item, worktree, model.
2. **Authority:** the granted categories, quoted from the authority file; messages and inbox entries narrow, never widen; anything
   outside the grant is written under `needs` and held.
3. **Trust:** the `.parent` rule (Section 6); the owner's direct input counts and is logged as an override.
4. **Status file:** use the helper (Section 11) at every step boundary and state change.
5. **Reporting:** send only the `DOORBELL` line the helper prints, to the parent only; details in the status
   file. Read and ack the inbox at every step boundary (Section 7.2). Parents: the short-turn rules.
6. **Long commands:** anything over about 2 minutes runs in the background with a watcher. Never wait inside a
   tool for a human (never AskUserQuestion): to ask the owner, write the need and end the turn (Section 5.3).
7. **Unmapped actions:** an outward action the profile doesn't bind is written as a need of kind
   `unmapped_action` with its normalised signature and a proposed category; set `held_for_owner`, end the turn.
8. **Decisions:** the rule in Section 8; on a downgraded model, `ESCALATE` on anything unpredicted.
9. **Repo rules:** the working repo's CLAUDE.md applies, including its check runner and guardrails.
10. **When done:** set the final state, send the doorbell it prints, stay idle. Never exit; the parent stops you.

### 9.3 Role sections

Each brief adds its role's job and done-condition from Section 3. Highlights:

- **Orchestrator:** the restart protocol (Section 13.1), the growth flow (Section 5.5), lease reconcile, model
  tiering and concurrency.
- **Coordinator:** the item's phases in order; when to decompose; launching spec and task sessions with
  `--worktree` passed explicitly (sessions otherwise start in the main checkout); requesting leases for its workers.
- **Spec session:** follow the factory's `write-spec` skill; open decisions go to the coordinator as one batch.
- **Task worker:** plan by `write-plan` if needed, build by `worker-session`, end checks; request its private
  resources at launch (Section 12).
- **Integrator:** merge order, checks, e2e, issue closing, baselines, cleanup hand-off, wait reporting; merging
  `factory/*` branches into the gate (Section 5.7), never anything into main.
- **Utility:** the list, and nothing else.

### 9.4 Where briefs live

Templates are versioned in the factory repo under `C:\factory\briefs\` and reviewed like the skills:
`core.md` (the shared core) and one file per role. A role template pulls the core in with `{{core}}`; every
other `{{name}}` is a placeholder. The orchestrator fills in a copy per session in the effort folder
(`briefs\<session>.md`, Section 14). Placeholders:

| Placeholder | Value |
|---|---|
| `{{core}}` | the text of `briefs/core.md` (rendered first) |
| `{{role}}`, `{{session_name}}`, `{{parent}}`, `{{model}}` | identity |
| `{{effort}}`, `{{repo}}`, `{{repo_dir}}`, `{{work_item}}`, `{{worktree}}`, `{{branch}}` | the work |
| `{{gate_branch}}`, `{{main_branch}}` | the repo's gate and main branch names |
| `{{effort_dir}}`, `{{status_dir}}`, `{{factory_home}}` | state locations |
| `{{factory_dir}}`, `{{factory_url}}` | the factory repo as a path and as a `file:///` URL (for `import()`) |
| `{{authority_file}}`, `{{categories}}`, `{{authority_quote}}` | the authority file, the granted letters, and the lines quoted from it |
| `{{factory_wt}}` | the effort's factory worktree (branch `factory/<effort>`), whose `.factory\` is in force (Section 5.7) |
| `{{profile_file}}`, `{{decisions_file}}` | the current repo profile and `.factory\decisions.jsonl`, both in `{{factory_wt}}` |
| `{{checks}}`, `{{max_parallel}}` | the profile's checks (heavy ones marked); the orchestrator's session limit |
| `{{role_section}}` | free text the parent adds for this one session (the item, the list, merge order) |

## 10. Orchestrator files

| File | Holds |
|---|---|
| `README.md` | The effort's goal, scope, the items, the orchestrator's rules, and its restart protocol |
| `state.md` | The dependency graph, every session (name, id, role, parent, state), holds, and the time it was last reconciled. Starts with `orchestrator_name:` and `orchestrator_id:` lines that the watchdog reads |
| `decisions.jsonl` | Every decision the orchestrator made or relayed in this effort, with reasoning and who answered |
| `authority-vN.md` + `versions.json` | The approved authority files, one per version, with their hashes |

Coordinators keep the same set (minus authority) under `issues\<item>\`. The lease ledger is machine-wide
(Section 12), not per effort. Answers to growth and tuning questions go to the repo's
`.factory\decisions.jsonl`, not the effort's decision log.

## 11. Status files

### 11.1 Three files per session

| File | Written by | Holds |
|---|---|---|
| `status\<name>.json` | the model, via the helper | the current snapshot |
| `status\<name>.heartbeat.json` | a hook (`tools/heartbeat.mjs`), after every tool call | `updated`, `last_tool`, `turn_started` |
| `status\<name>.log.jsonl` | the helper, one line per change | history: state changes, answered needs, overrides, forge writes |

Plus, per session, `inbox\<name>.jsonl` (written only by its parent) and `inbox\<name>.ack.json` (only by the
session), and for a parent `inbox\<name>.seen.json` (the last `updated` read per child) (Section 7.2).

All three status files are written only by that session. Splitting the hook's heartbeat from the model's snapshot means they
never overwrite each other.

**Liveness comes from `claude agents --json`, not the heartbeat.** The spike showed hooks fire only between tool
calls, so a single 25-minute command leaves a 25-minute gap (T3). `claude agents --json` shows `status`
(`busy`/`idle`) and `state` (`working`/`blocked`/`done`) accurately mid-command. The heartbeat records what the
session last did; the snapshot records progress and needs. The heartbeat never sends a message and is never a
trigger: parents read it only in the restart protocol and the lease reconcile.

**How the hook knows its session (D57).** A `claude --bg` session gets no environment from its launcher, so the
hook can't rely on `FACTORY_SESSION`/`FACTORY_STATUS_DIR`. Every launcher (start-effort, the dry run, and parents
per their briefs) runs `tools/heartbeat.mjs register` right after `claude --bg`: session name, the effort's status
dir, the printed short id and, for a session launched with `--worktree`, its worktree
(`<repo>\.claude\worktrees\<name>`), into `<FACTORY_HOME>\machine\heartbeat-sessions.json` (one entry per status dir
and name, under a lock; a new id after a resume-as-copy is registered again). The hook reads its input's
`session_id` and `cwd` and picks: the entry whose id the `session_id` starts with; else the entry whose worktree
holds `cwd` (longest wins); else the environment (manual runs); else it writes nothing. The orchestrator runs in
the main checkout, which the owner's own sessions share, so it is registered by id only. FACTORY_HOME is `--home`,
the environment, else `C:\factory-home`. The hook always exits 0.

**Where the hook is installed (D70, decided by the managing session 2026-12-04).** A session whose branch is reset
to the gate loses a repo-level hook (the gate carries no `.claude/settings.json`), and its heartbeat froze. So the
recommended install is **user level**: `node C:\factory\tools\install.mjs --user-heartbeat` merges the same two
hooks into `~/.claude/settings.json` (`FACTORY_USER_SETTINGS`, else `CLAUDE_CONFIG_DIR\settings.json`, else the
home folder's; `--settings F` for another file): parsed and merged, every key and hook kept, idempotent, the file
copied once to `settings.json.factory-backup` before the factory's first change, invalid JSON refused; `--remove`
takes the factory hooks out again. The hook then runs for every Claude Code session on the machine (about 75 ms of
node start-up per tool call), and writes only for sessions in the registry: an unregistered session resolves to
nothing and nothing is written. The repo-level option (`--with-heartbeat`) stays. **No double writes:** the
user-level commands carry `--user-level`; a hook invocation without it (repo level) writes nothing when the
user-level settings carry a `--user-level` heartbeat hook for the same event and the same FACTORY_HOME (chosen over
a per-invocation guard file: one small read, no shared state, and a repo hook for another FACTORY_HOME, such as a
dry run's, keeps working). `heartbeat.mjs register` warns (and registers anyway) when neither the user-level
settings nor the session's worktree `.claude\settings.json` (or `settings.local.json`) carries the hook; without
`--cwd` it can check only the user level.

### 11.2 The helper

```
node C:\factory\tools\status.mjs update --name item-12-t2 --dir <effort>\status --state building --next "Step 5: wire the entry"
node C:\factory\tools\status.mjs show item-12-t2 --dir <effort>\status
node C:\factory\tools\status.mjs answer item-12-t2 n3 --answer "directory_listing" --by item-12-coord
```

It validates against the schema, stamps the time, writes atomically (temp file, then rename), and appends the log
line. `init`, `update` and `need` end with `DOORBELL <state> <updated>` or `no doorbell (...)` (Section 7.2;
`doorbell-states` lists the two sets). `show` prints a readable view for the owner. `init` creates the snapshot at launch, `need <kind>` adds a need
(`owner_gate` and `unmapped_action` also set `held_for_owner`), and `update --patch '{json}'` replaces whole
top-level fields (leases, forge writes, live target).

### 11.3 The snapshot

```json
{
  "schema": 1,
  "session": { "name": "item-12-t2", "id": "c72e93c0", "host": "DEV-PC", "role": "task_worker",
               "parent": "item-12-coord", "model": "opus", "effort": "high" },
  "work": { "effort": "phase-3", "item": "item-12 task t2", "worktree": "C:\\src\\my-app\\.claude\\worktrees\\item-12-t2",
            "branch": "item-12-t2", "plan": "specs/item-12/tasks/02-listing.plan.md" },
  "authority": { "file": "C:\\factory-home\\efforts\\my-app\\phase-3\\authority-v3.md", "categories": ["A","B","E"] },
  "state": "waiting_decision",
  "updated": "2026-12-03T14:20:05Z",
  "last_action": "Step 4 done: added the listing read with tests (12 passing)",
  "next_step": "Step 5: wire the listing into the registry",
  "needs": [
    { "id": "n3", "kind": "decision", "question": "Registry entry name: listing or directory_listing?",
      "options": ["listing", "directory_listing"], "recommendation": "directory_listing",
      "why_escalated": "Name is public; reaches past this task",
      "asked_at": "2026-12-03T14:19:50Z", "routed_to": "item-12-coord" },
    { "id": "n4", "kind": "unmapped_action", "question": "May I run scripts/seed.mjs against the local test db?",
      "signature": "run scripts/seed.mjs", "proposed_category": "E",
      "trying_to": "seed fixture rows for the listing tests", "asked_at": "2026-12-03T14:20:01Z",
      "routed_to": "item-12-coord" }
  ],
  "leases": [ { "resource": "test-db:my_app_item_12_t2", "granted_at": "2026-12-03T13:02:00Z" } ],
  "gh_writes": [
    { "at": "2026-12-03T13:40:11Z", "kind": "push", "target": "origin/item-12-t2", "ref": "a1b2c3d", "category": "B" }
  ],
  "live_target": { "kind": "local_test_db", "database": "my_app_item_12_t2", "api_url": null, "web_url": null,
                   "lease": "test-db:my_app_item_12_t2" }
}
```

**`state` values:** `launching`, `planning`, `building`, `checking`, `waiting_resource`, `waiting_decision`,
`held_for_owner`, `blocked_env`, `ready_for_integration`, `escalated`, `done`, `failed`, `stopped_handoff`. Only the
attention states (Section 7.2) ring the parent. `authority.categories` can never contain K, L or M; the helper rejects it.

### 11.4 Needs, overrides and forge writes

- **Needs:** `kind` is `decision`, `resource`, `owner_gate`, `env` or `unmapped_action` (which also carries
  `signature` and `proposed_category`). When answered, a need moves from the snapshot to the log with `answer`,
  `answered_by` (the parent's name, or `owner-direct` for an attach) and `answered_at`. This makes override
  logging automatic.
- **`gh_writes`** is cumulative for the session's life: the audit trail, the duplicate check on restart, and the
  cleanup list when an item merges.

### 11.5 `live_target`

The environment where the session's tests run and write data. `kind` is `local_test_db`, `local_stack` (dev
server and ports, e.g. e2e) or `staging`; `null` for sessions that run no data-writing tests. Every live target is
backed by a lease. Production is never a live target (category K). Staging needs category N.

## 12. Shared resources and leases

### 12.1 The bottleneck is the machine

What runs out first is usually CPU, memory and disk, not the repo: several full suites or builds at once slow every
session down. Fixed ports and single shared containers are the other limit. The repo profile declares the shared
things (`resources`) and marks the heavy checks; the lease ledger enforces them.

### 12.2 One ledger per machine

The ledger is **machine-wide**: `<FACTORY_HOME>\machine\leases.json` (log: `leases.log.jsonl`), used by every
effort and every repo on the machine, so two efforts can't both take the `heavy` slots. It is changed only through
`tools/leases.mjs` (request, release, revoke, reconcile, show), which takes a lock file and writes atomically.
The first declaration of a resource fixes its kind and slots; a conflicting declaration is refused.

Typical resources (the profile declares the real ones):

| Lease | Kind | Held by | Notes |
|---|---|---|---|
| `heavy` | **Counted, 2 slots to start** | any session running a check the profile marks `heavy` | Held for the length of the run. The real throttle |
| `test-db:<name>` | Exclusive, one per session | the session that created it | A private database per session, so full runs in different sessions don't share state. Dropped by cleanup |
| `e2e-stack` | Exclusive | normally the integrator | Fixed ports and dev-server caches; also takes a `heavy` slot. Reassess configurable ports if e2e requests queue |
| `<container>-admin` | Exclusive, drains everyone | utility | Restarting a shared container; every holder of a lease on it pauses |
| `staging` | Exclusive | category N holders | One session writing to staging at a time |
| `gate-merge` | Exclusive, permanent | the integrator | Implied by the role; listed so the ledger is complete |

### 12.3 Rules

- Requests go up the chain; grants come back down. The holder records them in `leases` and `live_target`.
- No fixed expiry while the holder is alive and not `blocked` for more than about 15 minutes. Maximum holds:
  `heavy` 60 minutes, `e2e-stack` 90 minutes (or the profile's `max_hold_minutes`); past that the orchestrator asks
  the holder, it doesn't revoke (`reconcile` lists them as overdue).
- A stale lease (holder gone or blocked) is revoked with `REVOKE`, logged, and cleaned up by a utility session
  (ports freed, containers stopped) before anyone else gets it.
- A holder that is a process rather than a claude agent (`adopt.mjs apply`, the dry run's setup, `install.mjs`)
  records its `pid` on request; `reconcile` treats it as live while that process exists (`process.kill(pid, 0)`)
  and revokes it once it has exited, whatever the agents listing says. The process's start time is recorded with
  it (`pid_started`; Windows: PowerShell `Get-Process` StartTime, about a second; elsewhere `ps -o lstart=`), and
  reconcile compares it: a different start time (the pid was reused) is stale. If the pid is alive but its start
  time can't be read (3 attempts, short backoff), the entry is left held and listed under `unconfirmed` (logged);
  the orchestrator tells the owner and acts on nothing (D60). An entry with no recorded start time (older, or
  unreadable at request) is judged by the pid alone (D56).
- Order: the integrator first, then work on the longest dependency chain, then oldest request first.
- The ledger must agree with every session's `leases` and `live_target`. A mismatch is investigated, never
  silently fixed.

## 13. Restart and recovery

### 13.1 Orchestrator restart protocol (runs on every start)

1. Read `state.md` and note when it was last reconciled. Make sure the effort's factory worktree exists
   (`factory-commit.mjs ensure`, Section 5.7). Check the authority file carries `approved_by`/`approved_at`.
   Run `tools/check-gate.mjs`: an ALERT (factory/install merged into the gate) goes to the owner at once and stops
   further gate merges until they answer; nobody reverts it on their own.
2. Run `claude agents --json --all` and `ListAgents`; match every session in `state.md` by name. Record live or
   missing, `status`, `state`, its status file's `updated` and its heartbeat (the one place, with the lease
   reconcile, where heartbeats are read).
3. Update the `.parent` files if this orchestrator replaced another (and the `orchestrator_name:` and
   `orchestrator_id:` lines of `state.md`). After a replacement, the children read the old orchestrator's
   unacked entries as `INFO` only: list them (`inbox.mjs former --by <you>`, read-only), review each against the
   files and re-append under your own name whatever is still needed, `PAUSE`/`ABORT`/`REVOKE` first (D59); step 6
   rings them. Then read every child's current file in one pass
   (`inbox.mjs changed`; the last-read stamps survive in `inbox\<orchestrator>.seen.json`). No "report your
   state" message: the files are the report. A replacement coordinator does the same for its own children.
4. Apply the missing-session policy (13.2) to anything missing, and to any child it shows as interrupted (listed
   idle in a working state with a heartbeat older than 20 minutes, as after a usage limit; D66). Every resume uses
   the full id and is checked right after (Section 4, D69).
5. Reconcile the machine lease ledger: `node C:\factory\tools\leases.mjs reconcile` with the agents listing, then
   compare the ledger's holders for this effort with the status files.
6. Outstanding answers and grants are already in the children's inboxes, which survive a stop. Ring every child
   with unread entries once: `inbox.mjs due --resend`.
7. Write a restart report and update `state.md`.

The spike ran this twice, including after killing the orchestrator and a worker; the fresh orchestrator rebuilt the
picture from files in under a minute and caught the missing worker (T10).

### 13.2 Missing sessions

| Situation | Action |
|---|---|
| Stopped, last state `done` or `ready_for_integration` | Mark finished; cleanup handles the rest |
| Stopped mid-work, worktree intact | **Resume the same session** (`claude --bg --resume <full id>`, no flags, keeps the id; the full id from `tools/agents.mjs resolve`, then `agents.mjs check`: blocked goes to the owner, not retried) with: "You were interrupted. Re-read your status file and log, check your worktree and the remote against `gh_writes`, then carry on." |
| Resume fails | **Relaunch** with the same name and role brief plus a handoff from its status file, log and worktree |
| Listed idle in a working state (`launching`, `planning`, `building`, `checking`), heartbeat older than 20 minutes | Interrupted (e.g. by a usage limit; D66): send "You were interrupted. Re-read your status file and inbox, then carry on." |
| Third unexpected stop within an hour (a usage limit doesn't count), or a worktree or live target in a state the status file doesn't explain | **Escalate to the owner**; no retry |

Applies to all of them:

- A missing session's leases are revoked and cleaned up before anything resumes; the resumed session asks again.
- Before repeating anything outward-facing, the session checks the remote against `gh_writes`, so nothing is
  pushed, commented on or merged twice.
- Names never change, so `.parent` files stay valid. If a coordinator is missing, its workers continue settled
  work and hold at their next decision.
- If the orchestrator is missing, messages to it fail as "not listed". Sessions record that, continue settled work,
  and hold at decisions until it returns.

### 13.3 Watchdog

A Windows scheduled task (`tools/watchdog.ps1`) checks every 10 minutes that the orchestrator named in the effort's
`state.md` is alive (`claude agents --json --all`). If not, it restarts it **once** (`claude --bg --resume
<full orchestrator id>`); if that fails, or the orchestrator dies again, it notifies the owner with a Windows
notification. Every resume it makes (restart, wake, probe) first resolves the short id in `state.md` to the full
`sessionId` (`tools/agents.mjs resolve`, by id and name; not found or ambiguous => nothing resumed, one
notification), and reads the listing again after it: blocked (`status: waiting` / `state: blocked`) is a
failure, notified once and never retried (D69). The script never registers itself; it carries a commented `Register-ScheduledTask` example.
It needs only the two first lines of `state.md`, so efforts started before D65 are covered unchanged.

**Usage limits: the alarm clock (D65-D67, the owner 2026-12-04).** When the account hits a usage limit every session
stops (Claude Code prints e.g. `You've hit your session limit · resets 6:30am (UTC)` and exits 1). The watchdog is
the alarm clock; the wake-up is automatic.

- *Detection, every tick* (`tools/usage-limit.mjs survey`): the tail of `claude logs <name>` of the orchestrator
  and of every session in `status\` that is not busy is parsed (`parseLimit`: ANSI stripped; any kind, `·`/`-`/`|`
  separator, 12- or 24-hour time, optional date, parenthesised UTC or IANA zone, else the machine's zone; the next
  occurrence after the message was seen; an unreadable time gives `resets_at: null`). The output of the watchdog's
  own restart attempt is parsed too: a restart that hits the limit holds and isn't counted as the one restart.
- *Fallback with no message:* the orchestrator listed, nobody busy, at least one child in a working state, and
  every working child and the orchestrator with no activity (heartbeat, status `updated`, `state.md`) for 20
  minutes => a hold with `resets_at: null`.
- *The hold* is machine-wide (limits are per account): `<FACTORY_HOME>\machine\usage-hold.json`
  `{ since, resets_at, source, kind, raw, efforts, woken, tails }`, written atomically under a lock; several limits
  keep the latest reset. A new hold shows one Windows notification. While it is active (reset unknown or ahead)
  the watchdog restarts nothing, counts no restart and sends no "died again" alert; an effort whose orchestrator
  is gone joins the hold.
- *Wake:* the first tick at or after `resets_at` + 2 min resumes the orchestrator with `claude --bg --resume <full
  id>` (no flags, same id) and a self-contained wake prompt: run the restart protocol, resume missing children per
  13.2, and send each interrupted child (13.2) its message. The prompt spells the step out because an orchestrator
  launched earlier runs on a brief rendered without it. The resume prompt is the watchdog's only channel; it writes
  no inbox entry (it is not the orchestrator's `.parent`). The effort is marked woken (the file goes when every
  held effort woke) and the owner is notified. A wake that fails with the limit again re-holds with the new reset
  time; another failure notifies the owner once and returns the effort to the normal path.
- *Reset unknown:* each tick reads the logs again for a time; with the orchestrator gone, the wake resume is the
  probe (it works => the hold is lifted for every effort); listed and no longer stalled => woken, nothing resumed.
- A log tail that already woke its effort is consumed (its hash in `machine\usage-limit-consumed.json`), so the old
  message in a log doesn't hold again; new output that hits the limit differs.
- `start-effort` refuses with `USAGE_HOLD` (printing `resets_at`) while a hold is active; `--print` still works.
  The owner drops a hold by hand with `node C:\factory\tools\usage-limit.mjs hold clear`.

## 14. File layout

```
<FACTORY_HOME>\                              (env var, default C:\factory-home; outside any git repo)
  machine\leases.json, leases.log.jsonl, leases.lock      the machine-wide lease ledger
  efforts\<repo>\<effort>\
    README.md
    state.md
    decisions.jsonl
    authority-v1.md, authority-v2.md, ..., versions.json
    authority-vN.draft.md                    the next version until the owner approves it (not a version)
    briefs\<session>.md                      rendered from the factory's templates
    sessions\<session>.parent                written only by that session's parent
    status\<session>.json
    status\<session>.heartbeat.json
    status\<session>.log.jsonl
    inbox\<session>.jsonl                    entries for that session, written only by its parent
    inbox\<session>.ack.json                 the session's ack (and ignored entries), written only by it
    inbox\<parent>.seen.json                 a parent's last-read status stamp per child, refused entries
    issues\<item>\README.md, state.md, decisions.jsonl    coordinator files (and the item's text if it has no forge issue)
    factory-wt\                              git worktree of branch factory/<effort>: the .factory in force
  efforts\<repo>\adopt\factory-wt\           git worktree of branch factory/adopt (adoption)
  efforts\<repo>\install\factory-wt\         git worktree of branch factory/install (the launcher; the owner merges it)

<repo>\.factory\                             (the living factory, in the working repo's git; category M;
                                              committed only on factory/* branches, reaches main only by the owner)
  profile-v1.yaml, profile-v2.yaml, ...      the repo profile, one file per version (repo categories inside)
  versions.json                              hashes of every version
  decisions.jsonl                            the owner's answers to tuning and growth questions

<repo>\.claude\                              (only what tools/install.mjs writes, on factory/install; category M)
  skills\orchestrate\SKILL.md                the thin launcher: drives the factory's start-effort.mjs
  settings.json                              only with --with-heartbeat: the heartbeat hooks, merged in

C:\factory\                                  (the factory repo, in git, reviewed)
  categories\base.md                         the base categories
  briefs\*.md                                brief templates per role
  skills\*\SKILL.md                          tune-categories and the orchestrated-mode pipeline skills
  templates\orchestrate\SKILL.md             the launcher skill install.mjs renders into a repo
  tools\status.mjs, heartbeat.mjs, inbox.mjs, leases.mjs, decisions.mjs, profile.mjs, adopt.mjs, scan.mjs, growth.mjs,
       factory-commit.mjs, start-effort.mjs, install.mjs, check-gate.mjs, usage-limit.mjs, agents.mjs, watchdog.ps1,
       dry-run.mjs
  schemas\                                   JSON Schemas
```

When an effort closes, its folder is archived outside git and only a summary is committed to the working repo.

## 15. What adopting a repo changes

**In the repo (the owner, category M)**
- `.factory\` with the first profile version and the decisions file, from `tools/adopt.mjs` and the tuning skill,
  committed on branch `factory/adopt` by `tools/factory-commit.mjs`. The integrator may merge it into the gate;
  it reaches main when the owner merges main.
- The working repo's CLAUDE.md, if it has rules such as "sessions never talk to each other" or "never start a
  pipeline skill yourself": an exception for orchestrated sessions.
- Optionally, the launcher: `.claude/skills/orchestrate/SKILL.md` and, with `--with-heartbeat`, the heartbeat hook
  (`tools/heartbeat.mjs`) merged into `.claude/settings.json`, from `tools/install.mjs` on branch
  `factory/install`, which only the owner merges (Section 5.8).

**Setup**
- Folders sessions launch in must be trusted once: run `claude` there and accept the prompt (T1). Worktrees inherit
  their repo's trust.
- Remote Control on for the orchestrator, so escalations reach the owner's phone (not yet proven, Section 16).
- The watchdog scheduled task, registered by the owner per effort.

## 16a. Decided by the owner (2026-12-03)

- **Base-text actions:** the generic actions the base text names (push own branch, gate merge, routine forge
  writes) count as mapped by the base text (Section 5.4); profiles need not bind them.
- **Category J (promote to staging):** owner-only by default; not granted to sessions.
- **Growth versions:** the owner approving an answer approves the profile and authority versions rendered from it;
  the orchestrator writes them with no second approval step.
- **Category N (staging writes):** granted per effort in the authority file.
- **Two factories:** the base factory (`C:\factory`, changes only by a new factory version) and the living
  factory (`<repo>\.factory\`, the repo-specific layer only, committed in the product repo's git). Tools, briefs
  and skills always run from `C:\factory` (Section 1).
- **Committing `.factory\` changes:** no commit-to-main path may exist in the factory. Factory changes go on
  `factory/<effort>` (adoption: `factory/adopt`) and contain only `.factory/` paths; the integrator may merge a
  `factory/*` branch into the gate (D); it reaches main only by the owner's main merge (K) (Section 5.7).
- **Repo categories:** allowed beyond A-N, created only by the owner's explicit answer carrying a definition,
  always grantable, never owner-only, never a sub-scope or alias of K, L or M, recorded in the profile; ids O-Z,
  then OO-ZZ (Section 5.2). K, L and M remain owner-only always.

- **Concurrent efforts on one repo:** `.factory` writes take turns under the exclusive lease
  `factory-config:<repo>`, after bringing the factory branch up to date with the gate; a rebase conflict stops and
  holds for the owner (Section 5.7).
- **Factory-commit right:** the authority file states that the orchestrator, and only it, may commit and push
  `factory/*` through `tools/factory-commit.mjs`; it is not a category (Section 5.1).
- **Accepted as they are:**
  - *Repo categories in disguise:* no mechanical check that a repo category isn't a K, L or M action under another
    name; only the owner creates repo categories, and that is the safeguard.
  - *`answered_by` trust:* the `answered_by` of a growth or adoption answer is trusted as for every other record
    (status answers, decisions); nothing verifies it cryptographically.
  - *Dry-run seeding commit:* the dry run's single commit of the sample product to main, in its throwaway sample
    repo, is accepted. It is not a path for product repos: nothing in the factory commits to main there.

- **Installed launcher:** a thin `orchestrate` skill (and optionally the heartbeat hook) goes into
  `<repo>\.claude\`; tools, briefs and skills still run from the factory. It travels on `factory/install`, which
  only the owner merges; the integrator's `factory/*` right excludes it (Section 5.8).

- **Communication (D47-D50):** heartbeats never message; only attention states (and a new need) ring the parent,
  as `DOORBELL <state> <updated>` decided by the helper; receivers act on the current file and drop stale
  doorbells, many in one pass; instructions go down as inbox entries written only by the `.parent`, read and acked
  by the child, surviving its stop; at most one outstanding doorbell per child, PAUSE/ABORT/REVOKE sent at once;
  entries never widen authority; managers keep turns short (Section 7.2).
- **Communication, accepted as they are (D59):**
  - *Resource needs ring:* a new need of kind `resource` rings the parent although `waiting_resource` is a
    progress state.
  - *MERGE entries:* `MERGE <branch>` only triggers a merge the integrator already holds under D; it grants nothing.
  - *Widening check and identity:* the check on entry text is a keyword backstop; `--from`/`--as` identity is
    trusted, not verified (the same accepted risk as D36/D45).
  - *Replaced parent:* its entries count as `INFO` only; the replacement re-appends what is still needed
    (`inbox.mjs former`, Section 13.1 step 3).
  - *Doorbell race:* a busy child that had just read and was ending its turn misses a new entry until the
    parent's next `inbox.mjs due` (every pass, and every attention doorbell from that child starts one).
- **Leases and growth, decided and accepted (D60):**
  - *Unreadable start time:* a live pid whose recorded start time can't be read is `unconfirmed`, never revoked;
    the owner is told (Section 12.3). A readable, different start time is still reuse => revoked.
  - *Growth approvals trust `answered_by`:* the decisions line a growth version names (D54) is trusted as written;
    no signature in v1 (same family as D36). Revisit if efforts run unattended for long.
  - *Pre-D41 authority:* an effort whose authority has no approval must get a newly approved version before any
    growth (fail closed, `BASE_NOT_APPROVED`).

## 16. Open items

- **Effort levels per role (the owner, later):** only the orchestrator's is fixed (`medium`, D64). The launch
  commands in the orchestrator and coordinator briefs leave `--effort <effort level>` to the launching session's
  judgment, and escalation copies (`--resume <id> --model opus`) pass none. The owner will give levels per tier or
  role; then one table feeds both briefs and §4, and escalation copies pass it explicitly.
- **Heartbeat registry gaps (D57):** a session's first tool calls, before its parent registers the printed id, get
  no heartbeat when it runs in the main checkout (the orchestrator); a session the parent forgot to register gets
  none at all. Not yet checked against a live `claude --bg` session that its hook input carries the full
  `session_id` with the printed short id as prefix (spike T1 says the short id is that prefix). To be confirmed by
  the dry run: `npm run dry-run -- check` prints, per session, whether its heartbeat file exists; the orchestrator
  is registered by id only, so its heartbeat confirms the prefix match (D60).

- **Blocked after a launch or resume (D69):** `agents.mjs check` and the watchdog treat `state: blocked` as a
  failure. The spike (T1) also saw `state: blocked` on a session that had ended its turn with a question, which is
  how factory sessions hold; a resumed session that holds within the check's 15 s would be reported as a failed
  launch (reported, not retried; the owner looks). Version 2 saw it in practice: `wake.mjs` treats only `status: waiting` as
  a prompt, and wakes a session that is `blocked` because its turn ended.
- **Liveness by pid (D71):** `agents.mjs check` counts a listed busy/idle session whose `pid` no longer runs as
  gone. Whether a held idle session that "lost its process" still lists a pid, or drops out of the listing, is not
  yet known; both read as gone.
- **Browser checks (D73):** the binary fallback (no Playwright in the repo) takes a screenshot and reads the
  rendered DOM only; script checks need the repo's own Playwright. The off-host block is the browser's proxy and
  resolver flags (plus the route handler under Playwright), not an OS firewall: the page can't reach off-host
  through the browser, but the app under test's own server process is not constrained by it; that server stays
  under the L rules (D74: briefs say so). "Own app's port only" is a brief rule, recorded in each screenshot's
  sidecar (host, port), not enforced: the tool can't tell which loopback port the session started.
- **Phone notifications:** a background session's push produced no visible notification with Remote Control off
  (T11). Re-test with `--remote-control` before relying on it.
- **Usage-limit stall with a listed orchestrator (D66):** a no-message hold whose orchestrator stays listed idle is
  never probed (resuming a live session is untested); the effort waits until activity returns or the owner attaches
  or clears the hold, and `start-effort` is refused machine-wide meanwhile.
- **Usage-limit message seen late:** a time without a date is read as its next occurrence after the watchdog saw
  it; a message first seen after its reset (machine asleep through it) holds until that time the next day.
  The owner clears it by hand (`usage-limit.mjs hold clear`).
- **Watchdog notifications:** the watchdog shows a Windows notification on the desktop; a phone channel needs
  Remote Control.
- **Not yet tested:** cost and machine load with many sessions at once. Measure on a first small real effort (two
  or three items).
- **Enforcing "no AskUserQuestion":** the briefs forbid it; orchestrated sessions could also be launched with
  `--disallowed-tools AskUserQuestion` so it can't happen by accident.

## Appendix: commands

| Purpose | Command |
|---|---|
| Adopt a repo | `node C:\factory\tools\adopt.mjs <repo>`, then the `tune-categories` skill |
| Browser check (A, loopback) | `node C:\factory\tools\browser-check.mjs http://127.0.0.1:<port>/ --repo <worktree> --out <effort dir>\artifacts\<session> [--expect-text T] [--script F]` |
| Heartbeat hooks, user level (recommended) | `node C:\factory\tools\install.mjs --user-heartbeat` (merges into `~/.claude/settings.json`, backup first; `--remove` undoes) |
| Install the launcher | `node C:\factory\tools\install.mjs <repo> [--with-heartbeat] --push` (branch `factory/install`; the owner merges it) |
| Start an effort | `/orchestrate <effort>` in the repo, or `node C:\factory\tools\start-effort.mjs <repo> --effort <e> --grants-file <f> --readme <f> --print`, then the same with `--approve` on the owner's go |
| Gate backstop | `node C:\factory\tools\check-gate.mjs <repo> --gate <gate> --main <main> [--fetch]` (exit 3: factory/install is in the gate; tell the owner) |
| Start a session | `claude --bg --name <n> --worktree <w> --model <m> --effort <e> --add-dir <effort dir> --permission-mode auto "<launch prompt>"` |
| List sessions (scripts) | `claude agents --json` (add `--all` for stopped ones) |
| Watch or answer one | `claude attach <name>`; **←** back to the agent view, **Ctrl+Z** back to the shell; the session keeps running |
| Recent output | `claude logs <name>` |
| Stop / remove | `claude stop <id>`, `claude rm <id>` (also removes its worktree) |
| Full id for a resume | `node C:\factory\tools\agents.mjs resolve <short id or name> [--name N]` (never resume with the short id) |
| Check a launch or resume | `node C:\factory\tools\agents.mjs check <id> --name <n>` (exit 3 blocked: report; 4 gone) |
| Continue a stopped session | `claude --bg --resume <full id>` |
| Escalate a session's model | `claude --bg --resume <full id> --model opus "<launch prompt>"` (forks a copy: new id, register it again) |
| Inbox and doorbells | `node C:\factory\tools\inbox.mjs append <child> --from <parent> --kind <K> ...` / `changed --by <parent>` / `due --by <parent>` / `former --by <parent>` / `read <me> --as <me>` / `ack <me> --seq N --as <me>` |
| Status snapshot | `node C:\factory\tools\status.mjs update ...` / `show <name>` / `answer <name> <need> ...` |
| Leases | `node C:\factory\tools\leases.mjs <request, release, revoke, reconcile or show> ...` |
| Factory worktree / commit | `node C:\factory\tools\factory-commit.mjs ensure <repo> --name <effort>` / `lock <repo> --name <effort> --holder <session>` / `commit <repo> --name <effort> --holder <session> -m "..." --push` / `unlock ...` |

Notes from the spike: `--session-id` is ignored with `--bg`, so sessions are addressed by `--name` and the printed
id is recorded; prompts with quotes break in PowerShell, so briefs live in files.
