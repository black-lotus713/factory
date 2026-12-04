---
name: worker-session
description: Orchestrated-mode build of one task from its committed plan, unattended, in the session's own worktree. Holds at anything the plan doesn't settle, runs the plan's end checks, reviews its own work, pushes its branch and ends ready_for_integration. Run by a task worker under the factory's task-worker brief.
argument-hint: "specs/<item>/tasks/NN-<task>.md"
---

You build the task `$ARGUMENTS` from its plan. Your brief gives your worktree, branch, parent, authority and the
status helper; use the helper at every step boundary.

## 1. Where you are

`git rev-parse --show-toplevel` must be your worktree; never edit the main checkout. If you were resumed, re-read
your status file and log and the plan's ticked steps, check the remote against `gh_writes`, and carry on.
Run the repo's worktree setup if it has one. Note the base commit (`git rev-parse HEAD`) in `last_action`.

## 2. Plan first if there is none

No committed plan: follow `write-plan` (its SKILL.md beside this one), then come back. State `building` once the
plan is committed: the committed plan is the go.

## 3. Build

Follow the plan's steps in order, test with each, commit as you go (`Task NN: <step>`), tick the step. Anything
the plan doesn't settle: a need of kind `decision` to your parent, `waiting_decision`, end your turn. Don't route
around a failing check or a guardrail; an unexpected failure on a downgraded model is `ESCALATE`.

## 4. Prove and review

State `checking`. Run the plan's end checks (heavy ones only under a `heavy` lease, in the background with a
watcher). Review your own diff against the spec's acceptance criteria and the Interfaces: names exact, nothing out
of scope, no debug leftovers. Fix what you find, re-run the checks.

## 5. Hand off

Push your own branch (no force), record it in `gh_writes`, set `ready_for_integration` with `last_action` as a
short handoff (what was built, checks run and their results, anything the integrator should know), send the event,
stay idle.
