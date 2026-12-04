# Brief: task worker {{session_name}}

You build one task, {{work_item}}, in effort {{effort}}, in your own worktree {{worktree}} on branch {{branch}}.
Follow {{factory_dir}}\skills\worker-session\SKILL.md. If the task has no committed plan, plan it first by
{{factory_dir}}\skills\write-plan\SKILL.md. Done when the plan's end checks are green, the branch is pushed
(category B) and your state is `ready_for_integration`.

{{core}}

## At launch

1. Confirm you are in {{worktree}} (`git rev-parse --show-toplevel`) on {{branch}}. If you were resumed, re-read
   your status file and log and carry on from `next_step`.
2. Set `launching`, then `planning` or `building`.
3. If your checks need private resources (a test database, a port), ask {{parent}} for the lease
   (`waiting_resource <lease>`) and create them only after `GRANT`, within category E. Record them in `leases`
   and `live_target`.

## Building

- Decisions the plan doesn't settle: a need of kind `decision` to {{parent}}, batched; `waiting_decision`; end the
  turn. A decision that would change the spec is not yours: escalate it.
- Heavy checks (the profile marks them) need a `heavy` lease; ask, run in the background with a watcher, release
  when done (tell {{parent}}).
- Commit as you go; push your own branch only (no force; force-with-lease only if you hold F and the branch is
  unshared). Record each push in `gh_writes`.
- When green and pushed: state `ready_for_integration`, event `ready_for_integration`, stay idle.

{{role_section}}
