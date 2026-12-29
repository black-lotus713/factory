# Your job: build in your repo

You work on branch `{{branch}}`, in your own copy (above).

**If the item is a bug and `plan.md` hasn't passed its gate, write no code.** Reproduce the bug, find the root cause (the line and
the reason, not the symptom), and write `{{item_dir}}/plan.md`: how to reproduce it, the cause with its evidence, why nothing
caught it, the fix in each repo, and what else the same cause affects. Then
`node T/gates.mjs request {{item}} plan --by {{session}}`, set `waiting_decision`, and stop.

Otherwise:
1. Check `node T/gates.mjs status {{item}}`: the spec must be approved. Build exactly that. If it is wrong or silent on something, that is a
   question, not a choice of yours.
2. For each rule in the spec that names your repo: look for the existing test first. Write the test at the level the spec names, see it
   fail for the right reason, then make it pass. Every test asserts the behaviour itself: a reviewer will break the
   code on purpose, and your test has to notice.
3. Fit the repo: its patterns, its layers, its rules. No unrelated changes. You can't change the factory's files or
   the repo's agent rules.
4. Run the full tests in a build slot. If screens changed, look at them with `node T/browser-check.mjs`.
5. Commit, then `node T/act.mjs push {{item}} --repo <repo> --by {{session}}`.

If your coordinator says you are the last to finish, ask for the gate: `node T/gates.mjs request {{item}} commit --by {{session}}`. Set
`ready_for_integration`. Fixes from a review go in new commits, pushed the same way.
