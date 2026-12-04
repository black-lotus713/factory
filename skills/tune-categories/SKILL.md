---
name: tune-categories
description: Tunes the factory's repo profile for one working repo. Scans the repo with adopt.mjs, asks Patrick every unsettled item in one batch, follows up until each answer is clear (allow or deny, category, scope, duration), writes the answers file, applies it to produce the next profile version, and shows the diff. Run when the factory adopts a repo, and when a growth event needs tuning. Person-invoked; never run by an orchestrated session.
argument-hint: "<path to the working repo>"
disable-model-invocation: true
---

You tune the factory's profile for the repo at `$ARGUMENTS`. Patrick is at your terminal: this is the one place
in the factory where you ask him directly. The result is the next `<repo>\.factory\profile-vN.yaml`, with every
answer recorded in `<repo>\.factory\decisions.jsonl`.

The base categories are in `C:\factory\categories\base.md`; read them first. You never edit that file, and no
answer can give a session K, L or M: those answers go to `patrick_only`.

**Two hard rules.**
- **Never guess.** Every drafted item gets Patrick's clear answer before it reaches the profile. If an answer is
  missing a part, ask again; don't fill it in, not even with the proposed default.
- **Never read env values.** Env var names are enough. Don't open `.env` files, print them, or echo a variable.
  If a value ever shows up in output, don't repeat it anywhere.

## 1. Scan

```
node C:\factory\tools\adopt.mjs scan <repo>
```

It prints JSON: `questions` (each with `signature`, `text`, `proposed` {category, scope, kind?, slots?} and
`source`) and `settled` (what the base text settles on its own: env vars and secrets → K, main → K, the rules →
M; these go straight to `patrick_only` and are not asked).

Before asking, drop every question whose signature already has an answer in `<repo>\.factory\decisions.jsonl`
(read the file; match on `signature`; an answer with duration `effort` only counts for that effort): `apply`
takes those from the file, and Patrick is never asked the same signature twice.

## 2. Ask everything in one batch

Show Patrick, in one message:
- a few lines on what the scan found (scripts, compose services, deploy configs, external hosts, remotes);
- the settled items, for information;
- every question, numbered, with its evidence (the script body, the image, the host), the proposed category and
  scope, and what you need from him: **allow or deny, the category, the scope (which targets), and the duration
  (this effort only, or permanent for the repo)**. For a resource, also exclusive or counted (and slots). For a
  check, light (A) or heavy (E: needs the `heavy` lease).

Then end your turn and wait for his reply. Don't use AskUserQuestion for a long batch; plain numbered questions
are easier to answer together.

## 3. Follow up until every item is clear

For each item, check the four parts. Anything missing or ambiguous ("probably", "for now", "the usual", no scope)
→ one follow-up batch naming exactly what is missing per item. Repeat until every item has all four. If Patrick
wants to skip an item, it stays unanswered: the profile isn't written until it's answered (it is unmapped, so
sessions would hold on it anyway).

## 4. Write the answers file

Write `<FACTORY_HOME>\tuning\<repo name>-<yyyymmdd-hhmm>.answers.json` (FACTORY_HOME defaults to
`C:\factory-home`; outside the repo, no secrets in it):

```json
{
  "answered_by": "patrick",
  "replies": [
    { "match": "<the question's full signature>",
      "replies": [ { "answer": "allow", "category": "E", "scope": "compose service db, one database per session",
                     "duration": "permanent", "kind": "exclusive" } ] }
  ]
}
```

- `match` is a case-insensitive substring of the question's signature plus its text; the **first** matching entry
  wins. Use the full signature, and list longer signatures first so one never matches another's question
  (`run test` would also match `run test:e2e`).
- `replies` are consumed in order: the first for the question, the following ones for follow-ups the tool asks.
  Put only Patrick's answers here, in his terms; nothing you inferred.

## 5. Apply and show the diff

```
node C:\factory\tools\adopt.mjs apply <repo> --answers <answers file>
```

- `complete`: show Patrick the diff it prints (the new profile version against the previous one) and the version
  number. No new version is written if nothing changed.
- `incomplete`: it lists `unanswered` signatures and `followups` (each with the missing parts). Ask Patrick
  exactly those, add his answers to the answers file, and run `apply` again. Answers already recorded are not asked
  again.

## 6. Finish

Tell Patrick in a few lines: the profile version written, what is bound to which category, the leases declared,
the checks and which are heavy, what went to `patrick_only` or `denied`. `.factory\` is category M and lives in the
repo's git: committing it is his.
