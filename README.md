# Factory

Run a team of Claude Code agents on several stories and bugs at once, across repos and machines, from one session.
You approve the specs and the changes that matter, and tests have to prove every change before it ships.

```mermaid
flowchart LR
    You([You]) <--> O[Orchestrator]
    O --> A[Item A<br/>coordinator]
    O --> B[Item B<br/>coordinator]
    A --> A1[Worker<br/>api repo]
    A --> A2[Worker<br/>ui repo]
    B --> B1[Worker<br/>api repo]
    A1 --> G{Proof and<br/>commit gate}
    A2 --> G
    B1 --> G
    G -->|passes| S[Ship]
    G -->|fails| R[Back to its<br/>coordinator]
```

Agents write code quickly, but they also approve their own mistakes. The factory splits the work so that no agent can
pass its own, and it checks the result by running it.

## What it does

- **Works on many items at once.** Each story or bug gets its own coordinator, with a worker for every repo it touches.
- **Makes tests prove the change.** Each new test must fail on the old code, pass on the new code, and fail again when a
  reviewer breaks the behavior on purpose.
- **Keeps approvals honest.** Three separate sessions request, review, and decide on the exact commits. If the code
  changes afterwards, the approval no longer counts.
- **Asks you when it matters.** You approve every spec and anything on your repo's list of consequential changes, such as
  payments or permissions. By default you also approve every merge, until you let a repo ship by itself.
- **Runs on several machines.** They meet in a synced folder, with no server. If one goes down, its item can move to
  another and carry on from the last push.
- **Fits how you already ship.** Setup scans your repo and interviews you about tests, reviews, and releases.
- **Does the routine work without a model.** Plain code watches pull requests and handles merges, releases, and cleanup.

## Life of an item

```mermaid
flowchart LR
    Spec --> Ok{You<br/>approve} --> Build --> Proof{Tests catch<br/>a break?} --> Gate{Three<br/>sessions agree?} --> Q{Consequential?}
    Q -->|no, and the repo<br/>ships by itself| Ship
    Q -->|otherwise| You2([You decide]) --> Ship
```

Bugs get one more gate: the same three-session check has to agree on the root cause before any code is pushed.

## Try it

You need [Claude Code](https://claude.com/claude-code), Git, and Node 24. There is nothing else to install.

```
git clone https://github.com/black-lotus713/factory
cd factory
npm test          # no network, no Claude sessions, no cost
npm run sample    # sets up two small sample repos and prints the next steps
```

`npm run sample` costs nothing by itself. The steps it prints start real Claude Code sessions, which do cost money.

## Use it on your repo

`<factory>` is where you cloned this repo. The factory keeps its state in `C:\factory-home` on Windows and
`~/factory-home` on Linux.

1. Install the hooks, once per machine: `node <factory>/tools/install.mjs --user-guard`, then the same command with
   `--user-heartbeat`.
2. Set up your repo, which takes about 15 minutes. In a normal Claude Code session, say: "Follow
   `<factory>/skills/setup-repo/SKILL.md` for `<repo>`."
3. Run `node <factory>/tools/launch.mjs --attend` once. Then keep the loop running, through restarts too:
   `node <factory>/tools/autostart.mjs install`.
4. Open `claude` in the `orchestrator` folder of the factory's home, run `/orchestrator`, and say what you want built.
5. Open `swarm.html` in the factory's home to watch every item, session, and machine.

To add a second machine, run `node <factory>/tools/machines.mjs share <synced folder> --name <this machine>`, then run
`node <synced folder>/join.mjs --name <machine>` on the new one.

## Know the limits

- **The guard isn't a sandbox.** It reads the commands agents run, so a program an agent writes could still act. Use
  branch protection, and keep production credentials off the machine.
- **The main machine has no stand-in.** If it goes down, nothing new finishes until it is back.
- **GitHub is the only platform included.** For others, setup writes an adapter that you read and approve first.
- **It uses real Claude Code sessions,** so running many items at once uses your plan or budget faster.

[docs/v2.md](docs/v2.md) has the full list.

## Learn more

| Read | For |
|---|---|
| [docs/v2.md](docs/v2.md) | How it works, what asks you, and every limit |
| [DECISIONS.md](DECISIONS.md) | Why it works this way, one decision at a time |
| [docs/v1.md](docs/v1.md) | The original single-repo flow, which still works |
| [docs/design.md](docs/design.md) | The design under both versions |

<details>
<summary>The tools, by job</summary>

| Tool | What it does |
|---|---|
| `item`, `launch`, `wake` | Items across repos, and starting and waking their sessions |
| `gates`, `proof`, `preview`, `ship` | Reviews and approvals, proof runs, building repos together, and what happens next |
| `guard`, `act`, `approvals` | What sessions can't do, the checked way to do it, and standing approvals |
| `tick`, `autostart`, `watch-prs`, `overlap`, `cleanup`, `slot`, `swarm`, `news` | The routine work, without a model |
| `machines`, `join`, `remote` | Several machines through a synced folder, and steering their sessions |
| `setup`, `interview`, `adapters/github.mjs` | A repo's setup, and the platform adapter |

</details>

## License

[MIT](LICENSE)
