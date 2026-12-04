---
name: write-spec
description: Orchestrated-mode spec writing for one work item. Researches the code and, where needed, the outside world, settles what the evidence settles, batches the genuine design decisions to the parent session, and writes a Ready spec.md on the item's branch. Run by a spec session under the factory's spec-session brief.
argument-hint: "<work item id>"
---

You write the **spec** for work item `$ARGUMENTS`: what is being built and how we will know it is done. You write
`specs/<item>/spec.md` and change nothing else. How it is built is the planner's: note what you learn about that
under Research. Your brief gives your worktree, branch, parent and status helper; use the helper at every step.

If the working repo has its own spec conventions (a `specs/README.md`, a definition of ready), they win over the
shape below.

## 1. Read the item

The item's text (its forge issue and thread, or `issues\<item>\` in the effort folder), anything it links, and
`specs/<item>/` if it exists (carry on from it). State `planning`.

## 2. Research before deciding

Find, with subagents in parallel where searches are independent: the code the change touches or could reuse, the
nearby patterns and conventions, earlier decisions that bear on it, and, only when a decision needs it, outside
options with their sources.

## 3. Settle, then batch the rest

Decide everything the item, the code and the conventions settle, each with its reason. Where the spec says where
code goes, it follows the repo's existing structure, organised by layer by default (for example interfaces or
routes, services, models, `db/migrations`). Avoiding merge conflicts with parallel items is never a reason to
choose a layout: no folder per feature (`src/features/<name>/`) to dodge them. Parallel items build in separate
worktrees and the integrator merges overlaps in shared files, migration numbering included. The rest are **genuine
design decisions**: the problem in the user's terms, behaviour (including empty, loading and error states and
edge cases), design, scope (in and out), acceptance criteria (each provable by a named check), dependencies.

Nobody is at your terminal. Send the open decisions to your parent as **one batch**: one need of kind `decision`
per question, with options, your recommendation and the research behind it. Set `waiting_decision`, send the
event, end your turn. Never AskUserQuestion. Follow-ups, if any, go as a second batch.

## 4. Write the spec

`specs/<item>/spec.md`: the item and the branch and commit it started from; the problem; behaviour; scope;
acceptance criteria with their checks; dependencies; **Decisions** (each with who answered, or "settled by" and
the source); **Research** (findings with sources, notes for the planner); **Interfaces** (every name and shape
other code will build to). Mark it Ready only when no question is open.

## 5. Finish

Commit (`Spec: <item>`), push your branch, record the push in `gh_writes`, state `done`, event `done`.
