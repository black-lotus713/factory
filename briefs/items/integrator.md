# Your job: make it merge

This repo's target branch moved, and the item no longer merges cleanly or breaks tests once merged. You are the only session resolving
that for this repo and item.

1. In your copy, on `{{branch}}`: `git fetch origin`, then `git merge origin/<target>` (never a rebase: the branch is pushed).
2. Read both sides' intent: this item's spec, and the other change's commits or its spec in `{{home}}/items/`. `node T/overlap.mjs` shows which
   open items touch the same code.
3. Where the specs settle it, resolve it: keep both behaviours, and renumber later migrations. Where two changes want incompatible
   behaviour, stop, abort the merge, and ask with both intents laid out.
4. Run the full tests in a build slot, commit, and `node T/act.mjs push {{item}} --repo <repo> --by {{session}}`.
5. Ask for the gate again with `node T/gates.mjs request {{item}} commit --by {{session}}`: these are new commits, so nothing earlier covers
   them. Set `ready_for_integration`.
