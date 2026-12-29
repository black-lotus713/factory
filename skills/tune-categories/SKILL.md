---
name: tune-categories
description: Tunes the factory's repo profile for one working repo. Scans the repo with adopt.mjs, asks the owner every unsettled item in one batch, follows up until each answer is clear (allow or deny, category, scope, duration), writes the answers file, applies it to produce the next profile version, and shows the diff. Run when the factory adopts a repo, and when a growth event needs tuning. Person-invoked; never run by an orchestrated session.
argument-hint: "<path to the working repo>"
disable-model-invocation: true
---

You tune the factory's profile for the repo at `$ARGUMENTS`. The owner is at your terminal: this is the one place
in the factory where you ask them directly. The result is the next `.factory\profile-vN.yaml`, with every answer
recorded in `.factory\decisions.jsonl`, committed on branch `factory/adopt` in its own worktree
(`<FACTORY_HOME>\efforts\<repo name>\adopt\factory-wt`, created from the gate) by `tools\factory-commit.mjs`.
You never write `.factory\` in the repo's main checkout, and nothing here commits to or pushes main: the
integrator may merge `factory/adopt` into the gate, and it reaches main only when the owner merges main.

The base categories are in `C:\factory\categories\base.md`; read them first. You never edit that file, and no
answer can give a session K, L or M: those answers go to `owner_only`.

**Repo categories.** If no base category fits an item, the owner may define a repo category for this repo
(base.md, "Repo categories"). Only they do: you may point out that none fits and suggest the next free id (O, P,
...), but a category exists only when their answer gives its id, name and description. Never present a K, L or M
action as a repo category.

**Two hard rules.**
- **Never guess.** Every drafted item gets the owner's clear answer before it reaches the profile. If an answer is
  missing a part, ask again; don't fill it in, not even with the proposed default.
- **Never read env values.** Env var names are enough. Don't open `.env` files, print them, or echo a variable.
  If a value ever shows up in output, don't repeat it anywhere.

## 1. Scan

```
node C:\factory\tools\adopt.mjs scan <repo>
```

It prints JSON: `questions` (each with `signature`, `text`, `proposed` {category, scope, kind?, slots?} and
`source`) and `settled` (what the base text settles on its own: env vars and secrets → K, main → K, the rules →
M; these go straight to `owner_only` and are not asked). Also settled, straight to `bindings`: local scripts
→ A, and the default A binding `browser-test 127.0.0.1` / `browser-test localhost` (headless checks of the
session's own app on loopback with `tools\browser-check.mjs`, off-host blocked, nothing downloaded, screenshots
outside git; D73). Never put the browser-test binding in the question batch: it is settled by the owner's decision.
List it with the settled items; if they want it narrowed or removed for a repo, record that as their explicit answer.

Questions marked `"decided": true` already have an answer in `<repo>\.factory\decisions.jsonl`: don't ask them.
`apply` takes those from the file, and the owner is never asked the same signature twice. (`node
C:\factory\tools\adopt.mjs <repo>` prints the same batch in readable form.)

## 2. Ask everything in one batch

Show the owner, in one message:
- a few lines on what the scan found (scripts, compose services, deploy configs, external hosts, remotes);
- the settled items, for information;
- every question, numbered, with its evidence (the script body, the image, the host), the proposed category and
  scope, and what you need from them: **allow or deny, the category, the scope (which targets), and the duration
  (this effort only, or permanent for the repo)**. For a resource, also exclusive or counted (and slots). For a
  check, light (A) or heavy (E: needs the `heavy` lease).

Then end your turn and wait for their reply. Don't use AskUserQuestion for a long batch; plain numbered questions
are easier to answer together.

## 3. Follow up until every item is clear

For each item, check the four parts. Anything missing or ambiguous ("probably", "for now", "the usual", no scope)
→ one follow-up batch naming exactly what is missing per item. Repeat until every item has all four. If the owner
wants to skip an item, it stays unanswered: the profile isn't written until it's answered (it is unmapped, so
sessions would hold on it anyway).

## 4. Write the answers file

Write `<FACTORY_HOME>\tuning\<repo name>-<yyyymmdd-hhmm>.answers.json` (FACTORY_HOME defaults to
`C:\factory-home`; outside the repo, no secrets in it):

```json
{
  "answered_by": "owner",
  "replies": [
    { "match": "<the question's full signature>",
      "replies": [ { "answer": "allow", "category": "E", "scope": "compose service db, one database per session",
                     "duration": "permanent", "kind": "exclusive" } ] }
  ]
}
```

- A reply that defines a repo category carries it in full, with `category` set to its id, and the file's
  `answered_by` must be `owner`:
  `{ "answer": "allow", "category": "O", "scope": "...", "duration": "permanent", "new_category": { "id": "O", "name": "...", "description": "..." } }`.
  Later replies may use `O` without defining it again.
- `match` is a case-insensitive substring of the question's signature plus its text; the **first** matching entry
  wins. Use the full signature, and list longer signatures first so one never matches another's question
  (`run test` would also match `run test:e2e`).
- `replies` are consumed in order: the first for the question, the following ones for follow-ups the tool asks.
  Put only the owner's answers here, in their terms; nothing you inferred.

## 5. Apply and show the diff

```
node C:\factory\tools\adopt.mjs apply <repo> --answers <answers file> [--push]
```

It creates branch `factory/adopt` and its worktree from the gate if they are missing (`--base <branch>` if the
repo has no gate yet), works there, and commits `.factory\` on `factory/adopt` with
`tools\factory-commit.mjs` (recorded answers are committed even when the batch is incomplete). `--push` pushes
that branch, and only that branch, to the remote.

While it writes and commits it holds the machine-wide lease `factory-config:<repo>` (other efforts on the repo may
write `.factory` too) and first brings `factory/adopt` up to date with the gate; it releases the lease when done.
If it refuses with `LEASE_BUSY` (another effort is writing: run it again later), `PENDING_FACTORY_MERGE` or
`NEEDS_GATE_MERGE` (a factory branch must be merged into the gate first) or `REBASE_CONFLICT` (aborted, nothing
changed), nothing was written: tell the owner. Never resolve a conflict inside `.factory\` yourself.

- `complete`: show the owner the diff it prints (the new profile version against the previous one) and the version
  number. No new version is written if nothing changed.
- `incomplete`: it lists `unanswered` signatures and `followups` (each with the missing parts). Ask the owner
  exactly those, add their answers to the answers file, and run `apply` again. Answers already recorded are not asked
  again.

## 6. Finish

Tell the owner in a few lines: the profile version written, what is bound to which category, the leases declared,
the checks and which are heavy, what went to `owner_only` or `denied`, any repo category they defined, and the
commit on `factory/adopt` (pushed or not). From there the integrator may merge `factory/adopt` into the gate; it
reaches main only when the owner merges main.
