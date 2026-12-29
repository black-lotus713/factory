---
name: orchestrate
description: Starts a factory effort on this repo. Checks the repo is adopted, asks the owner for the effort's goal, items and per-effort grants, then has the factory create the effort folder, factory worktree, authority file and orchestrator brief and launch the orchestrator as a background session. Person-invoked; never run by an orchestrated session.
argument-hint: "<effort name>"
disable-model-invocation: true
---

<!-- Installed by the factory ({{factory_version}}) with tools/install.mjs. Do not edit here: this file is the repo's
rules (category M); a newer factory version replaces it on branch factory/install, which the owner merges. -->

You start effort `$ARGUMENTS` on this repo for the owner, who is at your terminal. You are a thin launcher: every
step runs from the factory, never from this repo, and nothing of the factory is copied here.

**The factory** is at `{{factory_dir}}`. If the environment variable `FACTORY_DIR` is set, use that path instead
(the factory moved, or this is another machine). Below, `F` stands for that path. `FACTORY_HOME` (default
`C:\factory-home`) holds the efforts. If `F/tools/start-effort.mjs` doesn't exist, stop and tell the owner to set
`FACTORY_DIR` or re-run `F/tools/install.mjs` for this repo.

**Hard rules.**
- Never grant K, L or M: don't offer them, and if the owner names one, say it is theirs alone and leave it out. The
  orchestrator gets no category. The script refuses these anyway.
- Never write in this repo (no file, no commit, no `.factory\` edit). Everything goes to `FACTORY_HOME` and the
  effort's factory worktree, through the factory's scripts.
- Never launch without the owner's explicit go after they have seen the authority file and the launch command.
- Don't use AskUserQuestion for the batch: ask in one plain message, then end your turn and wait.

## 1. The repo and the name

- The repo is this repo's main checkout: `git rev-parse --path-format=absolute --git-common-dir`, minus the
  trailing `.git` (start-effort resolves it too).
- The effort name is `$ARGUMENTS`: letters, digits, `.`, `_`, `-`; not `adopt` or `install`. If it is missing or
  invalid, ask the owner for one.

## 2. Ask the owner, in one batch

- The effort's **goal** and **scope**, the **items** with their dependencies, and any **effort rules** (which
  roles get which categories, concurrency, items that are trivial enough for task workers without coordinators).
- The **grants for this effort**, per role (`coordinator`, `spec_session`, `task_worker`, `integrator`,
  `utility`): the base categories A-J and N (see `F/categories/base.md`), plus any repo categories the profile
  declares. Show the usual default for reference: integrator A, C, D; task_worker A, B; coordinator A, B, C.
- The **gate** branch if it is not `gate`, and the **base** of the factory branch if the adopted `.factory` is
  not in the gate yet (`factory/adopt`).

Follow up until every part is clear; never fill one in yourself.

## 3. Prepare and show (no session yet)

Write the README (goal, scope, items and dependencies, effort rules) to a temporary file and the grants as JSON
to another (e.g. `{"integrator":["A","C","D"],"task_worker":["A","B"]}`), outside this repo. Then:

```
node "F/tools/start-effort.mjs" <repo> --effort <name> --readme <readme file> --grants-file <grants file> --print
```

(add `--gate <branch>`, `--base factory/adopt` as the owner said). It checks the repo is adopted (`NOT_ADOPTED`:
tell the owner to adopt it with the tune-categories skill first), creates the effort folder and the factory
worktree, renders the authority file as a **draft** (`authority-vN.draft.md`, K, L and M refused), the
orchestrator brief, the `.parent` file and `state.md`, and prints them with the launch command. Show the owner the
draft's full text (printed between the draft markers) and the command. If it reports the folder is not trusted,
give them the trust steps it prints. If it prints a WARNING that this repo's installed orchestrate skill differs
from the factory's, or an ALERT about the gate, show it to the owner as printed (it does not stop the start).

## 4. Launch on the owner's go

Only when the owner says go, run the same command with `--approve` instead of `--print`. `--approve` turns exactly
the draft they were shown into the immutable `authority-vN.md` (with `approved_by` and `approved_at`); if the draft
changed since (`DRAFT_CHANGED`, `STALE_DRAFT`), go back to step 3 and show them the new one. Never pass
`--approve` without their go. The launch refuses without an approved authority file. It launches the orchestrator
with `claude --bg` from the main checkout, with its brief as a file and no quotes in the prompt, and records the
id in `state.md`.
Tell the owner the id and how to watch: `claude attach <name>-orch`. You are done; the orchestrator is now their
voice for the effort.
