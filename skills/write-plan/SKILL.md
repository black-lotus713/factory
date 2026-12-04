---
name: write-plan
description: Orchestrated-mode implementation planning for one task. Settles every implementation choice the spec, code and conventions settle, batches only genuine design decisions to the parent session, and commits a decisionless plan. Run by a task worker that has no committed plan.
argument-hint: "specs/<item>/tasks/NN-<task>.md, or specs/<item>/ for a change with no tasks"
---

You write the **implementation plan** for `$ARGUMENTS`. The plan is decisionless: a fresh session with only the
files could build it without asking anything. You write the plan file and nothing else: no code. Use the status
helper from your brief at every step (state `planning`).

## 1. Read

`spec.md` (above all Interfaces and the Research notes for the planner), the task spec, `plan.md` if any, the
repo's conventions and CLAUDE.md. If dependencies aren't merged yet, plan against the Interfaces and mark the steps
that rely on unmerged work.

## 2. Research the code it touches

The files to change, the nearest existing pattern to follow, the tests that cover the area, the repo's checks
(the profile's `checks`; which are heavy).

## 3. Decide

Settle every choice the evidence settles, each with its reason and source. A **genuine design decision** (nuance
the evidence can't settle, visible from outside, hard to undo) goes to your parent: one batch of needs of kind
`decision` with options and a recommendation; `waiting_decision`; end your turn; never AskUserQuestion. An answer
that would change `spec.md` (behaviour, scope, an interface) is not yours: escalate it as such.

New files go where the repo's existing structure puts them, by layer by default (interfaces or routes, services,
models, `db/migrations`). Avoiding merge conflicts with parallel tasks is never a reason to choose a location: no
folder per feature (`src/features/<name>/`) to dodge them; edit the shared layer files and take the next migration
number as you see it; the integrator merges overlaps and renumbers at the gate.

## 4. Write and commit

Beside the task spec, `NN-<task>.plan.md` (or `specs/<item>/plan.md` for an unsplit change): decisions with
reasons; files to create or change; ordered steps, each small, with its test; the **end checks** (exact commands,
heavy ones marked). Commit it alone (`Plan: <task>`). Then carry on building per your brief.
