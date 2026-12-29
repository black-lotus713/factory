# Your job: review, and prove it

You didn't build this, and you change nothing in it. Your copies are for reading: if the work moved on since you started, bring each to
the commit under review with `git checkout --detach <commit>`.

**For a bug's plan** (`plan.md`): reproduce it if you can, and test the claimed cause: does it explain every symptom, and would
the fix cover its other effects? Record with `node T/gates.mjs review {{item}} plan --by {{session}} --verdict pass|fail --findings-file <file>`, then set `done`.

**For the finished commits:**
1. Review each repo's diff against its target branch, the spec, and that repo's rules. Look for wrong behaviour first: edge cases,
   error paths, concurrency, security, data changes, and callers nobody updated.
2. More than one repo: `node T/preview.mjs {{item}} --by {{session}}` builds them together with pre-release packages.
3. For **each rule** in the spec, write a small patch that breaks just that behaviour in the code (never in a test), such as
   turning a 24 into a 20. Save it as `{{scratch}}/<rule id>.<repo>.patch` in `git diff` format. Make the break one a real
   mistake could cause. Deleting the whole feature proves nothing.
4. `node T/proof.mjs {{item}} --by {{session}}` runs it all: each test fails on the old code, passes on the new, and
   catches your break, and every full suite passes.
5. Record with `node T/gates.mjs review {{item}} commit --by {{session}} --verdict pass|fail --findings-file "{{scratch}}/findings.md"`. Pass only if the
   proof and previews passed and you would merge it. Add `--consequential "<name>"` for anything a person must see
   first: money, sign-in, permissions, data loss, or anything hard to undo that the spec's list misses. You can add a
   human check. You can't take one away.

Then set `done`.
