---
name: setup-repo
description: Set up a repo for the factory. Scans it, interviews the owner about how they build, test, review, and ship, and writes the repo's setup, including an adapter for a platform the factory doesn't ship. Person-invoked. Takes about 15 minutes.
argument-hint: "<path to the repo>"
disable-model-invocation: true
---

You set up the repo at `$ARGUMENTS`. The owner is at your terminal. The factory adapts to how they already work, so your job is to find that out,
not to suggest something better. `T` is the factory's `tools` folder.

**Never guess an answer.** Look first, show what you found, and ask. Never open `.env` files or print secrets.

## 1. Categories

Run the `tune-categories` skill's steps on the repo first, if it has no `.factory/profile-v*.yaml`. It writes the profile on branch `factory/adopt`.

## 2. Look

`node T/interview.mjs scan <repo>` prints what the repo already tells you (platform, target branch, rule files, test commands, build files, likely
sensitive folders) and the questions, each with what it found.

## 3. Interview

Ask in a few rounds, open questions first. What you must come away with:

- **Platform**: where the repo, the work items, and the builds live (GitHub, Azure DevOps, something else, or a mix).
- **From finished to live**: "Walk me through what happens today from finished code to live." That gives the target branch, whether people must
  vote and how many, and each environment in order, with the command that releases to it. A staging branch that deploys by
  itself is a direct merge into that branch with no release.
- **What is consequential here**: "What would you never want to ship without a person looking?" Payments, sign-in, permissions, migrations, and deletes
  are where to start. For each, the folders or files it lives in. This list always brings in a person.
- **Shipping by itself**: explain that the default is that they approve every merge. `auto` means that proven, inconsequential changes ship without
  asking. Set it only on their clear yes.
- **Core user flows**: what people come to the product to do. A change to one always gets an end-to-end test.
- **Tests**: their levels, lowest first (unit, service, and end-to-end, unless they work differently), the full command, and what a fresh copy needs first.
- **Previews**, if this repo is ever changed together with others: how it is built, and how another repo picks up a pre-release of it. `publish` and
  `consume` get `FACTORY_PREVIEW_VERSION` and one `FACTORY_PREVIEW_<REPO>` per repo. A local package folder or feed is the
  simplest answer.
- **Both systems**: if the repo will be worked on by both Windows and Linux machines, every command in the setup (tests, previews, releases)
  has to run on both. An `npm` script or a small `node` file does. Shell-specific syntax and fixed paths don't.
- **Rules**: any rule files beyond the usual ones, and files only they may change.
- **Off limits**: production hosts, tools, or commands no session may run. These become patterns in `guard.deny`.

## 4. An adapter, if the factory doesn't ship theirs

GitHub is shipped. For anything else, write `.factory/adapter.mjs` with the functions documented at the top of `<factory>/adapters/github.mjs`, using that
platform's own signed-in command line tool. No secrets in it. Map its votes to `approve`, `reject`, and `wait`. `mergePr` must refuse when the PR has moved past
`head`. Try the reading function (`prStatus`) on a real PR before you call it done. The rest runs only when the factory uses it.

## 5. Write it

Put the setup in a file outside the repo and check it with `node T/setup.mjs validate <file>`. `approved_by` is `"owner"`, and `approved_at` is when they
said yes to the whole thing. Read it back to them in plain words first. Then:

`node T/interview.mjs write <repo> --setup <file> [--adapter <file>] --push`

commits it on `factory/adopt`. They merge that branch themselves. Until then the factory reads it from `factory/adopt`.

If you wrote an adapter, have them read it: `node T/setup.mjs adapter <repo>`. On their yes, `node T/setup.mjs approve-adapter <repo> --hash <the hash shown>`. It
is refused until then, on each machine, and again whenever it changes.

## 6. This machine

`node T/item.mjs repo <name> <repo>` registers the repo. If they aren't there yet, `node T/install.mjs --user-guard` and `--user-heartbeat` install the hooks. The guard holds only
sessions the factory launches. Recommend the other half: branch protection on the platform, and tokens without production rights on this machine.
