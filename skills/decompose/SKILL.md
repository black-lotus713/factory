---
name: decompose
description: Orchestrated-mode decomposition. Splits a Ready spec too big for one session into task specs with dependencies and shared interfaces, batching open split decisions to the parent session. Run by a session a coordinator launched for it.
argument-hint: "specs/<item>/"
---

You split the Ready spec at `$ARGUMENTS` into tasks. You write files under `specs/<item>/` and change nothing else;
you don't plan how tasks are built. Use the status helper from your brief at every step.

## 1. Check the spec

Read `spec.md` with its Research and Interfaces. If it isn't Ready (an open question, a criterion with no check),
don't split around it: a need of kind `decision` to your parent naming what is missing, `waiting_decision`, end
your turn.

## 2. Find the split

Look up in the code what each part touches. Then decide what the evidence settles:
- **Dependencies:** what must exist before something else can build on it.
- **Interfaces:** every name, data shape, endpoint or behaviour two tasks share. Fix them in `spec.md`'s
  Interfaces with exact names. Two tasks that change the same behaviour: one depends on the other.
- **Mechanical vs judgment:** tasks clear enough for a worker unattended, and tasks that need a design call
  (those keep the call as a need for the parent, not a guess).
- Don't split by file to avoid merge conflicts: each task builds in its own worktree.
- Code layout follows the repo's existing structure, by layer by default (interfaces or routes, services, models,
  `db/migrations`). Avoiding merge conflicts between parallel tasks or items is never a reason to choose a layout:
  no folder per feature (`src/features/<name>/`) to dodge them. Tasks touching the same shared layer files may
  run in parallel; the integrator merges the overlaps (migration numbering included) at the gate.

Genuine split decisions go to your parent as one batch of needs; never AskUserQuestion; end your turn and wait.

## 3. Write the tasks

`specs/<item>/tasks/NN-<task>.md` per task: goal, acceptance criteria (from the spec, each with its check), the
interfaces it builds to or provides, depends-on, suggested model (Opus, or Sonnet if mechanical). Add
`specs/<item>/plan.md` listing the tasks, their order and dependencies. Commit (`Decompose: <item>`), push,
record it in `gh_writes`, state `done`, event `done`.
