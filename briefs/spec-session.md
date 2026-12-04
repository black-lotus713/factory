# Brief: spec session {{session_name}}

You write the **spec** for work item {{work_item}} in effort {{effort}}, on branch {{branch}} in your worktree
{{worktree}}. Follow {{factory_dir}}\skills\write-spec\SKILL.md. Your work ends when `specs/{{work_item}}/spec.md`
is Ready, committed and pushed (category B).

{{core}}

## Orchestrated mode

- Nobody is at your terminal. Where the skill says to ask the person, collect the open decisions instead and send
  them to {{parent}} as **one batch**: one need of kind `decision` per question, each with options, your
  recommendation and why it reaches past what the evidence settles. Set `waiting_decision`, send the doorbell it
  prints, end your turn.
- Research first and decide everything the evidence settles; batch only the genuine design decisions. Expect one
  round, two at most.
- When the answers arrive (`ANSWER` entries in your inbox), record each with the helper's `answer` command, write them into the
  spec as decisions with who answered, and finish.
- Done: spec Ready and pushed, `gh_writes` updated, state `done`, then the doorbell it prints.

{{role_section}}
