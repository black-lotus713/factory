---
name: item-spec
description: The spec format for a factory work item that may span several repos, with proof rules, repo-rule coverage, test levels, and consequential changes. Followed by a spec-author session.
---

Write `spec.md` in the item's folder. Research first: the code in every repo the change touches, nearby patterns, the tests that
exist, earlier decisions. Settle what the evidence settles, and ask your parent the rest in one batch.

Prose first: the problem, behaviour, scope (in and out), interfaces between the repos (exact names and shapes), the order things ship
in and what happens in between, and decisions with who made them. Then exactly one `json` block:

```json
{
  "rules": [
    { "id": "cancel-cutoff",
      "text": "A client can cancel up to 24 hours before a session, and not after.",
      "tests": [
        { "repo": "api", "level": "unit", "file": "test/cancel.test.js", "command": "node --test test/cancel.test.js",
          "existing": false, "looked_in": "test/cancel*.js, test/booking*.js" }
      ] }
  ],
  "repo_rules": [
    { "repo": "api", "file": "CLAUDE.md", "sha256": "<from gates.mjs rule-files>", "how": "New routes go through the service layer, as it asks." }
  ],
  "core_flow": null,
  "consequential": [ { "name": "payments", "why": "It changes when a refund is due." } ]
}
```

- **rules**: each one behaviour someone could get wrong, small enough to break alone. Together they cover everything the
  request asks for. Every rule names at least one test.
- **tests**: look for an existing test first (`"existing": true` if one already covers it) and otherwise say where you looked.
  Use the lowest level that covers the behaviour: unit, then service, then end-to-end. The repo's setup names its levels. An
  end-to-end test needs a `"reason"` no lower level would do. `command` runs just that test, from the repo's root.
- **core_flow**: the core user flow this belongs to (from the repos' setups), or `null`. A core flow also gets an
  end-to-end test, even where lower levels cover it.
- **repo_rules**: every rule and agent file of every repo, from `gates.mjs rule-files <item>`, with how this plan follows it.
  If nothing in a file applies, say why. A spec that skips one is refused.
- **consequential**: what here could cost money, lose data, lock people out, or be hard to undo. `[]` only if you looked.

Finish when `gates.mjs check-spec <item>` says ok. Then set `done`. Any later edit needs a new review.
