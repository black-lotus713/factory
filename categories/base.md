# Base categories

Fixed and generic: the same letters and order as the orchestration design (§5.2), without product names.
Every concrete action in a working repo is bound to one of these by the repo profile
(`<repo>/.factory/profile-vN.yaml`). An action no binding covers is **unmapped** and fails closed: the
session holds and asks; it never guesses a category.

| # | Category | What it covers |
|---|---|---|
| A | Local work in own worktree | edits, commits, local checks and builds inside the session's own worktree |
| B | Push own branch | push the session's own branch; no force |
| C | Routine forge writes | PRs into non-main branches, issue and PR comments, `State:` notes |
| D | Merge into non-main when green | merge a branch into the gate or a change branch once its checks pass (integrator) |
| E | Shared local test resources under a lease | private test databases, local containers, ports, `heavy` slots; only while the lease is held |
| F | Rewrite own unshared branch | rebase, `push --force-with-lease` on a branch only this session has pushed; plain `--force` or any shared branch is not F |
| G | Cleanup from a list | delete the worktrees, branches and local resources named on a list, nothing else |
| H | Issue lifecycle | close an issue on its merge; filing and editing issues stays Patrick's |
| I | Baselines and ratchets | update a recorded baseline or move a ratchet in its allowed direction |
| J | Promote to staging | merge or deploy the gate to staging |
| K | Main, production, releases, prod data, env vars, secrets | merge to main, releases, production deploys and hosting, production data, env var values, secrets |
| L | Anything external | email, third-party services and APIs, submissions, anything leaving the machine other than git and the forge |
| M | The rules | CLAUDE.md, settings, skills, repo profiles, authority files, the factory itself |
| N | Write test data to staging | verification that writes data to staging |

## The K/L/M rule

**K, L and M are Patrick-only, always.** No repo profile and no authority file can grant them to a session.
A profile lists this repo's concrete K, L and M actions under `patrick_only` so sessions recognise them; a
binding, a role grant or an authority grant naming K, L or M fails validation.

## Changing this list

This file is never edited by tuning or by growth. Tuning and growth only add or narrow a repo's bindings.
A change to this list (a letter, its wording or the K/L/M rule) is a new factory version.
