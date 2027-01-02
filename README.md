# Factory

Factory runs software work as real background Claude Code sessions, steered by one developer from one session.
Work items can span several repos and machines, no worker can pass its own work, and proven changes can ship
by themselves. It needs Node 24, has no dependencies, and runs no server. It was built for Windows first.

**Start with [docs/v2.md](docs/v2.md)**, which covers how it works, what asks you, and its limits.

## Quick start

Paths below are for Windows. On Linux the factory is usually `~/factory`, and its state is in `~/factory-home`.

1. Install the hooks, once per machine: `node C:\factory\tools\install.mjs --user-guard`, then the same
   command with `--user-heartbeat`.
2. Try it on two sample repos: `npm run sample`. It prints the steps. The sessions it leads to are real and
   cost money.
3. Set up your own repo, which takes about 15 minutes. In a normal Claude Code session, say: "Follow
   C:\factory\skills\setup-repo\SKILL.md for <repo>."
4. Run `node C:\factory\tools\launch.mjs --attend` once. Then keep the loop running, through restarts too:
   `node C:\factory\tools\autostart.mjs install`.
5. Open `claude` in `C:\factory-home\orchestrator`, run `/orchestrator`, and say what you want built.

For a second machine, run `node C:\factory\tools\machines.mjs share <synced folder> --name <this machine>`,
then run `node <synced folder>/join.mjs --name <machine>` on the new one. It ends with `machines.mjs check`, which
says what that machine still needs.

## Tools for items

| Tool | What it does |
|---|---|
| `item`, `launch`, `wake` | Items across repos, and starting and waking their sessions |
| `gates`, `proof`, `preview`, `ship` | Reviews and approvals, proof runs, building repos together, and what happens next |
| `guard`, `act`, `approvals` | What sessions can't do, the checked way to do it, and standing approvals |
| `tick`, `autostart`, `watch-prs`, `overlap`, `cleanup`, `slot`, `swarm`, `news`, `troubles` | The routine work, without a model |
| `machines`, `join`, `remote` | Several machines through a synced folder, and steering their sessions |
| `setup`, `interview`, `adapters/github.mjs` | A repo's setup, and the platform adapter |

---

# Single-repo efforts (version 1)

This part describes the original flow: an unattended orchestrator for one effort on one repo. It still works,
and version 2 uses its profiles, status files, inboxes, and leases. The guard and gates above don't apply to
it.

A small, product-agnostic setup for running a dependency graph of work items as **real background Claude Code
sessions**, managed by one orchestrator session, with the owner as the decision-maker. It is applied to a working
repo; it is not part of any product. Windows 10 first, Node 24, no dependencies, no services.

- What and why: [docs/design.md](docs/design.md) (roles, authority, trust, messages, status files, leases,
  restart, watchdog). Evidence: [docs/spike-findings.md](docs/spike-findings.md). Build spec: [SPEC.md](SPEC.md).
- Authority is by fixed **base categories** A-N ([categories/base.md](categories/base.md)). K, L and M (main and
  production, anything external, the rules) are the owner's, always. Each working repo has a **profile** that binds
  its concrete actions to those categories; anything unbound fails closed. The owner may add **repo categories**
  (ids O-Z, then OO-ZZ) to a repo's profile: always grantable, never K, L or M, created only by their answer.
- Two factories: this repo is the **base factory** (categories, tools, briefs, skills; it changes only by a new
  factory version). Each product repo's `.factory\` is its **living factory** (profile versions, decisions, repo
  categories), committed in that repo's git. Factory changes are committed only on `factory/<effort>` branches
  (adoption: `factory/adopt`) by `tools/factory-commit.mjs`, and contain only `.factory/` paths. The integrator
  may merge them into the gate; they reach main only by the owner's main merge. No factory path touches main.
  Efforts on one repo write `.factory` in turn, under the machine-wide lease `factory-config:<repo>`
  (`factory-commit.mjs lock`), and only the orchestrator holds the commit right its authority file states.
- A repo may carry a thin **launcher**: the `orchestrate` skill in `<repo>\.claude\` (and optionally the heartbeat
  hook), installed by `tools/install.mjs` on branch `factory/install`, which only the owner merges (the integrator's
  `factory/*` right excludes it). It calls the factory's scripts; nothing of the factory is vendored.
- Sessions talk through files; messages are only doorbells. Up: `status.mjs` prints `DOORBELL <state> <updated>`
  only for attention states and new needs, and the parent reads the current file (`inbox.mjs changed`), dropping
  stale doorbells. Down: the parent appends entries to the child's inbox (`inbox.mjs append`), which the child
  reads and acks at every step and which survives a stop. Heartbeats never message (docs/design.md Section 7).

## Layout

| Path | What |
|---|---|
| `categories/base.md` | the base categories A-N |
| `briefs/` | launch-brief templates: `core.md` plus one per role |
| `skills/` | `tune-categories`, and orchestrated-mode `write-spec`, `decompose`, `write-plan`, `worker-session` |
| `templates/orchestrate/SKILL.md` | the launcher skill `install.mjs` renders into a repo's `.claude/skills/orchestrate/` |
| `tools/` | `status`, `heartbeat`, `inbox`, `leases`, `decisions`, `profile`, `scan`, `adopt`, `growth`, `factory-commit`, `start-effort`, `install`, `check-gate`, `usage-limit`, `agents`, `browser-check` (.mjs), `watchdog.ps1`, `dry-run.mjs` |
| `schemas/` | JSON Schemas for status, profile, authority, decision, lease |

Run-time state lives outside git under `FACTORY_HOME` (env var, default `C:\factory-home`): the machine-wide lease
ledger in `machine\`, and one folder per effort in `efforts\<repo>\<effort>\`, which also holds the effort's factory
worktree `factory-wt\` (branch `factory/<effort>`): the `.factory` in force during the effort.

## Adopt a repo

1. Trust the repo folder once: `cd <repo>`, run `claude`, accept the trust prompt, exit. Background sessions
   can't accept it themselves; worktrees inherit it.
2. See what the factory would ask: `node C:\factory\tools\adopt.mjs <repo>` (prints the question batch; writes
   nothing).
3. Tune: in a Claude Code session, run the `tune-categories` skill (`C:\factory\skills\tune-categories\SKILL.md`)
   on the repo. It scans, asks the owner every unsettled item in one batch, follows up until each answer is clear
   (allow or deny, category, scope, duration), writes an answers file, runs
   `node C:\factory\tools\adopt.mjs apply <repo> --answers <file> --push`, and shows the diff.
4. The result is `.factory\profile-v1.yaml` and `decisions.jsonl`, committed on branch `factory/adopt` (created
   from the gate; `--base <branch>` if there is none yet) in `%FACTORY_HOME%\efforts\<repo>\adopt\factory-wt` and
   pushed. The repo's main checkout is untouched. The integrator may merge `factory/adopt` into the gate;
   the owner's main merge takes it to main.
5. Every new profile carries, settled and never asked, the default A binding `browser-test 127.0.0.1` /
   `localhost` (D73): sessions holding A check their own app visually on loopback with
   `node C:\factory\tools\browser-check.mjs http://127.0.0.1:<port>/ --repo <worktree> --out <effort dir>\artifacts\<session>`
   (installed Edge/Chrome, through the repo's own Playwright if it has one; nothing downloaded; off-host blocked;
   screenshots outside git). A repo adopted before D73 gets it by re-running `adopt.mjs apply <repo>` (it adds the
   newly settled entries as the next profile version, asking nothing) or through a growth answer from the owner.

## Install the heartbeat hooks (once per machine; recommended)

```
node C:\factory\tools\install.mjs --user-heartbeat
```

It merges the heartbeat hooks (PostToolUse, and UserPromptSubmit with `--turn-start`) into your user-level
`~\.claude\settings.json`, keeping every existing key and hook; before the factory's first change the file is
copied to `settings.json.factory-backup`. Re-running changes nothing; `--remove` takes the hooks out again. At user
level the hooks survive a session's branch being reset to the gate (which has no `.claude\settings.json`, so a
repo-level hook is lost and the heartbeat freezes; D70). They run for every Claude Code session on the machine
(about 75 ms per tool call) and write only for sessions in the factory's heartbeat registry. If a repo also carries
the repo-level hook (`--with-heartbeat`, below), that one stands down, so nothing is written twice.
`heartbeat.mjs register` warns when a session has neither.

## Install the launcher (optional)

After adoption, the owner can put a thin launcher into the repo, so an effort starts from inside it:

```
node C:\factory\tools\install.mjs <repo> [--with-heartbeat] --push
```

- It writes `.claude/skills/orchestrate/SKILL.md` (the `orchestrate` skill, person-invoked) and, with
  `--with-heartbeat`, merges the heartbeat hooks (`tools/heartbeat.mjs` on PostToolUse, and with `--turn-start` on
  UserPromptSubmit) into `.claude/settings.json`, keeping every existing key and hook. They only write the
  heartbeat file; they never message anyone. A `claude --bg` session gets no environment from its launcher, so the
  hook finds its session in `%FACTORY_HOME%\machine\heartbeat-sessions.json`, which every launcher fills right
  after a launch (`tools/heartbeat.mjs register`: name, status dir, the printed id, and the worktree for sessions
  launched with `--worktree`); a session it can't place gets no heartbeat. Prefer the user-level hooks (above):
  `--with-heartbeat` is kept for repos that want the hook in their own rules.
- The skill records where the factory is (`FACTORY_DIR` if set, else this folder); `FACTORY_DIR` at run time
  overrides it. Tools, briefs and skills still run from the factory.
- These files are the repo's rules (M): they are committed only on branch `factory/install` (from main, `--base`
  to change; worktree `%FACTORY_HOME%\efforts\<repo>\install\factory-wt`) by `factory-commit.mjs commit-install`,
  whose allowlist is exactly those two paths; anything else changed there refuses. `--push` pushes that branch
  only. The main checkout is untouched. **The owner merges `factory/install` themselves**; the integrator never does.
- Re-running with nothing new commits nothing; a newer factory version updates the skill and prints the diff.

## Start an effort

With the launcher installed and merged: in a Claude Code session in the repo, run `/orchestrate <effort>`. It asks
the owner for the goal, items and per-effort grants, shows the authority file and launch command, and launches the
orchestrator on their go. Without it, the same steps by hand:

1. Write the effort's README (goal, scope, the items and their dependencies, any effort rules: which roles get
   which categories, concurrency) and the grants as JSON, e.g. `{"integrator":["A","C","D"],"task_worker":["A","B"]}`
   (K, L and M are refused; the orchestrator holds none).
2. Prepare and look:
   `node C:\factory\tools\start-effort.mjs <repo> --effort <effort> --readme <file> --grants-file <file> --print`.
   It checks the repo is adopted (the gate, or `--base factory/adopt` while adoption isn't merged, must hold a
   profile), creates `%FACTORY_HOME%\efforts\<repo>\<effort>\` and its factory worktree (`factory/<effort>`),
   renders the authority file as a draft (`authority-v1.draft.md`, printed in full), the orchestrator brief
   (`briefs\<effort>-orch.md`), the `.parent` file and `state.md`, and prints the launch command. It warns (never
   refuses) when the repo's installed orchestrate skill differs from this factory's (with the diff), and alerts
   when the gate holds `factory/install` commits (`tools/check-gate.mjs`).
3. Launch on the owner's go: the same command, with the same grants, and `--approve` instead of `--print`.
   `--approve` turns exactly the draft they were shown into the immutable `authority-v1.md` (with `approved_by`, only
   `owner` or `owner-direct`, and `approved_at`); without the grants it refuses (`GRANTS_REQUIRED`), and
   grants that would not render exactly that draft are refused (`DRAFT_CHANGED`: print and show it again). The launch refuses without an approved authority
   file; an approved version with the same grants is reused, other grants (or an older file without approval)
   need a new, approved version. It checks the repo folder is trusted (fails closed), runs
   `claude --bg --name <effort>-orch --model opus --effort medium --add-dir <effort dir> ... "<launch prompt>"` from
   the main checkout (brief as a file, no quotes inside the prompt), and records the id in `state.md` and in the
   heartbeat registry (`%FACTORY_HOME%\machine\heartbeat-sessions.json`, below). Then it checks the session in
   `claude agents --json --all` (`tools/agents.mjs check`): listed blocked (`status: waiting` / `state: blocked`)
   or never alive fails the launch (`LAUNCH_BLOCKED` / `LAUNCH_NOT_ALIVE`; the id stays recorded, nothing is
   retried).
4. Optional: register the watchdog (`tools\watchdog.ps1`; a commented `Register-ScheduledTask` example is at its
   top). Watch with `claude attach <name>` (left arrow: agent view, Ctrl+Z: shell).
   The watchdog is also the usage-limit alarm clock (D65-D67): when the account hits a usage limit it holds the
   effort (`%FACTORY_HOME%\machine\usage-hold.json`, one notification) and, 2 minutes after the reset, resumes the
   orchestrator with a prompt to run its restart protocol. While a hold is active `start-effort` refuses
   (`USAGE_HOLD`; `--print` still works). Show or drop the hold: `node tools\usage-limit.mjs hold` / `hold clear`.
   It works for efforts started before this change (it reads only `state.md`'s first two lines).
   Every resume, by the watchdog or a parent session, uses the session's **full** id (D69): `claude --bg --resume`
   with the 8-character id plus flags can open an interactive picker inside the background session that blocks it
   forever. `state.md` keeps the short id; `node tools\agents.mjs resolve <short id or name>` prints the full one
   (fails closed when not found or ambiguous), and `node tools\agents.mjs check <id>` after a launch or resume
   reports a blocked session (the watchdog notifies once and does not retry).

`tools/dry-run.mjs` does the same for the sample repo (reusing `start-effort.mjs`) and is a working example.

## Test

```
npm test
```

The self-test from SPEC.md: status helper, leases, decisions, profiles, tuning. No network, no Claude sessions.

## Dry run (costs money: The owner runs it)

```
npm run dry-run              set up the sample repo and effort, launch the orchestrator
npm run dry-run -- check     print the pass criteria and where the run stands
npm run dry-run -- restart   stop the orchestrator mid-run and launch a replacement from the same files
npm run dry-run -- reset     remove the dry-run repo, remote and effort (refuses while its sessions are live)
```

It starts **real** background Claude Code sessions. It sets up `%FACTORY_HOME%\dryrun\sample-repo` (a copy of
`tests/fixtures/sample-repo` with a local bare remote, `main` and `gate`), adopts it with the scripted answers
on branch `factory/adopt` (committed and pushed by `tools/factory-commit.mjs`; main never gets `.factory`),
creates the effort with its factory worktree (`factory/dryrun`, from `factory/adopt`) and two trivial independent
items, renders authority-v1 (integrator A, C, D; task workers A,
B), and launches the orchestrator. The first run stops and tells you to trust the folder (`claude` there once).
Pass: both items reach `ready_for_integration` in parallel, the integrator merges both into `gate`, and a restart
mid-run rebuilds the state from files.
