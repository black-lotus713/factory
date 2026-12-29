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
| H | Issue lifecycle | close an issue on its merge; filing and editing issues stays the owner's |
| I | Baselines and ratchets | update a recorded baseline or move a ratchet in its allowed direction |
| J | Promote to staging | merge or deploy the gate to staging |
| K | Main, production, releases, prod data, env vars, secrets | merge to main, releases, production deploys and hosting, production data, env var values, secrets |
| L | Anything external | email, third-party services and APIs, submissions, anything leaving the machine other than git and the forge |
| M | The rules | CLAUDE.md, settings, skills, repo profiles, authority files, the factory itself |
| N | Write test data to staging | verification that writes data to staging |

### Default A binding: browser checks on loopback

Every new repo profile binds `browser-test 127.0.0.1` and `browser-test localhost` to **A**, settled by the
factory (D73) and never asked: a session holding A may render, screenshot and script-check **its own app under
test** on loopback, headless, with `tools/browser-check.mjs`, using an already-installed Edge or Chrome (through
the repo's own `playwright`/`playwright-core` if it has one; never a browser download or any install), with every
off-host request blocked and screenshots kept in the effort folder, outside git. It is loopback only, so it is never
L: a staging, production or any other non-loopback URL is not covered by it. The entries cite the owner's decision
(`decision: "D73 (the owner 2026-12-05)"`), which is the recorded answer; a repo opts out only through a growth
answer from them (a deny for the signature). The off-host block covers the browser only: the app server the session
starts stays under L (no off-host calls without a binding or the owner). Own app's port only (D74).

## The K/L/M rule

**K, L and M are owner-only, always.** No repo profile and no authority file can grant them to a session.
Since v2 a repo's setup may let **plain code** (`tools/act.mjs`, never a session) merge and release work that is proven,
passed every gate, and is not consequential (`shipping.mode: auto`, D77). The owner opts a repo in, the default is off,
and no session ever holds K, L or M because of it.

A profile lists this repo's concrete K, L and M actions under `owner_only` so sessions recognise them; a
binding, a role grant or an authority grant naming K, L or M fails validation.

## Repo categories

A working repo may have its own categories beyond A-N: an additive layer in its profile
(`categories: [{ id, name, description, decision, created_at }]`), never a change to this list.

- **Only the owner creates one**, by an explicit answer that carries the definition
  (`new_category: { id, name, description }`, with the answer's `category` set to that id). Tuning and growth
  never invent one; an answer naming an undeclared category without a definition gets a follow-up.
- **Ids:** one or two letters from O to Z (O, P, ... Z, then OO, OP, ... ZZ), never a base letter.
- **Always grantable**, like A-J and N: a binding, role grant or authority grant may name it. It is never
  owner-only and never a sub-scope or alias of K, L or M; those actions stay owner-only and go to
  `owner_only` whatever category an answer names.
- A binding or grant naming a category that is neither a base letter nor declared by the profile fails
  validation; an action bound to one holds.

## Changing this list

This file is never edited by tuning or by growth. Tuning and growth only add or narrow a repo's bindings (and
add the repo categories the owner defines, above).
A change to this list (a letter, its wording or the K/L/M rule) is a new factory version.
