# Factory

A small, product-agnostic setup for running a dependency graph of work items as **real background Claude Code
sessions**, managed by one orchestrator session, with Patrick as the decision-maker. It is applied to a working
repo; it is not part of any product. Windows 10 first, Node 24, no dependencies, no services.

- What and why: [docs/design.md](docs/design.md) (roles, authority, trust, messages, status files, leases,
  restart, watchdog). Evidence: [docs/spike-findings.md](docs/spike-findings.md). Build spec: [SPEC.md](SPEC.md).
- Authority is by fixed **base categories** A-N ([categories/base.md](categories/base.md)). K, L and M (main and
  production, anything external, the rules) are Patrick's, always. Each working repo has a **profile** that binds
  its concrete actions to those categories; anything unbound fails closed. Patrick may add **repo categories**
  (ids O-Z, then OO-ZZ) to a repo's profile: always grantable, never K, L or M, created only by his answer.
- Two factories: this repo is the **base factory** (categories, tools, briefs, skills; it changes only by a new
  factory version). Each product repo's `.factory\` is its **living factory** (profile versions, decisions, repo
  categories), committed in that repo's git. Factory changes are committed only on `factory/<effort>` branches
  (adoption: `factory/adopt`) by `tools/factory-commit.mjs`, and contain only `.factory/` paths. The integrator
  may merge them into the gate; they reach main only by Patrick's main merge. No factory path touches main.
  Efforts on one repo write `.factory` in turn, under the machine-wide lease `factory-config:<repo>`
  (`factory-commit.mjs lock`), and only the orchestrator holds the commit right its authority file states.

## Layout

| Path | What |
|---|---|
| `categories/base.md` | the base categories A-N |
| `briefs/` | launch-brief templates: `core.md` plus one per role |
| `skills/` | `tune-categories`, and orchestrated-mode `write-spec`, `decompose`, `write-plan`, `worker-session` |
| `tools/` | `status`, `heartbeat`, `leases`, `decisions`, `profile`, `scan`, `adopt`, `growth`, `factory-commit` (.mjs), `watchdog.ps1`, `dry-run.mjs` |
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
   on the repo. It scans, asks Patrick every unsettled item in one batch, follows up until each answer is clear
   (allow or deny, category, scope, duration), writes an answers file, runs
   `node C:\factory\tools\adopt.mjs apply <repo> --answers <file> --push`, and shows the diff.
4. The result is `.factory\profile-v1.yaml` and `decisions.jsonl`, committed on branch `factory/adopt` (created
   from the gate; `--base <branch>` if there is none yet) in `%FACTORY_HOME%\efforts\<repo>\adopt\factory-wt` and
   pushed. The repo's main checkout is untouched. The integrator may merge `factory/adopt` into the gate;
   Patrick's main merge takes it to main.

## Start an effort

1. Create `%FACTORY_HOME%\efforts\<repo>\<effort>\` with a `README.md`: goal, scope, the items and their
   dependencies, any effort rules (e.g. which roles get which categories, concurrency).
   Create the effort's factory worktree (branch `factory/<effort>` from the gate, which must already hold the
   adopted `.factory`; otherwise pass `--base factory/adopt`):
   `node C:\factory\tools\factory-commit.mjs ensure <repo> --name <effort>`. It prints the worktree path
   (`<effort dir>\factory-wt`); the profile, decisions and authority for the effort come from there.
2. Render the effort's authority file from the current profile plus Patrick's grants (K, L and M are refused):
   `node C:\factory\tools\profile.mjs render-authority <effort dir>\factory-wt --effort <effort> --grants "{\"integrator\":[\"A\",\"C\",\"D\"],\"task_worker\":[\"A\",\"B\"]}" --write <effort dir>`
   (from Git Bash, single-quote the JSON instead). Patrick approves it; it is never edited, only superseded.
3. Render the orchestrator brief from `briefs/orchestrator.md` (with `briefs/core.md` in place of the core
   placeholder; placeholders are listed in docs/design.md Section 9.4) into `<effort dir>\briefs\<name>.md`, and
   start `state.md` with the lines `orchestrator_name: <name>` and `orchestrator_id: pending`.
4. Launch it from the repo folder, with no quotes inside the prompt:
   `claude --bg --name <name> --model opus --effort high --add-dir <effort dir> --permission-mode auto "You are orchestrator <name> for effort <effort> on repo <repo>, started by Patrick. The approved authority file <file> grants you no categories: you manage only. Read your brief at <brief> and follow it."`
5. Optional: register the watchdog (`tools\watchdog.ps1`; a commented `Register-ScheduledTask` example is at its
   top). Watch with `claude attach <name>` (left arrow: agent view, Ctrl+Z: shell).

`tools/dry-run.mjs` does all of this for the sample repo and is a working example.

## Test

```
npm test
```

The self-test from SPEC.md: status helper, leases, decisions, profiles, tuning. No network, no Claude sessions.

## Dry run (costs money: Patrick runs it)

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
