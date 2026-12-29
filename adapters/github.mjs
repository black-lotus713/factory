// The GitHub adapter, through the `gh` CLI (signed in by the owner), and the worked example for writing another one.
// An adapter exports these async functions. `dir` is the repo's main checkout. Each throws when the platform refuses.
//   openPr({ dir, branch, target, title, body, draft })  -> { id, url }
//   markReady({ dir, pr })
//   prStatus({ dir, pr }) -> { state: open|merged|closed, draft, head, mergeable: true|false|null,
//                             votes: [{ by, vote: approve|reject|wait }], comments: [{ id, by, text }],
//                             checks: [{ name, state: pass|fail|pending }] }
//   mergePr({ dir, pr, head })      merges only if the PR is still at `head`
//   comment({ dir, pr, text })
//   queueBuild({ dir, branch, name }) -> { id }
//   updateItem({ dir, id, text, state })    comment on and/or change the tracker item
// No secrets in an adapter: use the platform CLI's own sign-in.
import { spawnSync } from 'node:child_process';

function gh(dir, args, input) {
  const r = spawnSync('gh', args, { cwd: dir, encoding: 'utf8', windowsHide: true, input, maxBuffer: 32 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw Object.assign(new Error(`gh ${args.slice(0, 2).join(' ')}: ${(r.stderr || r.error?.message || '').trim()}`), { code: 'PLATFORM' });
  return r.stdout.trim();
}
const VOTES = { APPROVED: 'approve', CHANGES_REQUESTED: 'reject' };

export async function openPr({ dir, branch, target, title, body, draft }) {
  const url = gh(dir, ['pr', 'create', '--head', branch, '--base', target, '--title', title, '--body-file', '-', ...(draft ? ['--draft'] : [])], body).split('\n').at(-1);
  return { id: url.split('/').at(-1), url };
}
export async function markReady({ dir, pr }) { gh(dir, ['pr', 'ready', pr]); }

export async function prStatus({ dir, pr }) {
  const p = JSON.parse(gh(dir, ['pr', 'view', pr, '--json', 'state,isDraft,headRefOid,mergeable,latestReviews,comments,reviews,statusCheckRollup']));
  const lines = JSON.parse(gh(dir, ['api', '--paginate', '--slurp', `repos/{owner}/{repo}/pulls/${pr}/comments`])).flat();
  return {
    state: p.state.toLowerCase(), draft: p.isDraft, head: p.headRefOid,
    mergeable: { MERGEABLE: true, CONFLICTING: false }[p.mergeable] ?? null,
    votes: (p.latestReviews || []).filter((r) => VOTES[r.state]).map((r) => ({ by: r.author?.login ?? '?', vote: VOTES[r.state] })),
    comments: [...(p.comments || []).map((c) => ({ id: `c${c.id}`, by: c.author?.login ?? '?', text: c.body })),
      ...(p.reviews || []).filter((r) => r.body).map((r) => ({ id: `r${r.id}`, by: r.author?.login ?? '?', text: r.body })),
      ...lines.map((c) => ({ id: `l${c.id}`, by: c.user?.login ?? '?', text: `${c.path}:${c.line ?? '?'} ${c.body}` }))],
    checks: (p.statusCheckRollup || []).map((c) => {
      const v = c.conclusion || c.state || c.status || '';
      return { name: c.name || c.context || 'check', state: /^(SUCCESS|NEUTRAL|SKIPPED)$/.test(v) ? 'pass' : /^(FAILURE|ERROR|CANCELLED|TIMED_OUT|ACTION_REQUIRED|STARTUP_FAILURE|STALE)$/.test(v) ? 'fail' : 'pending' };
    }),
  };
}
export async function mergePr({ dir, pr, head }) { gh(dir, ['pr', 'merge', pr, '--merge', '--match-head-commit', head]); }
export async function comment({ dir, pr, text }) { gh(dir, ['pr', 'comment', pr, '--body-file', '-'], text); }
export async function queueBuild({ dir, branch, name }) {
  if (!name) throw Object.assign(new Error('name the workflow file to run'), { code: 'PLATFORM' });
  gh(dir, ['workflow', 'run', name, '--ref', branch]);
  return { id: null };
}
export async function updateItem({ dir, id, text, state }) {
  const n = String(id).replace(/^#/, '');
  if (text) gh(dir, ['issue', 'comment', n, '--body-file', '-'], text);
  if (state === 'closed') gh(dir, ['issue', 'close', n]);
  else if (state === 'open') gh(dir, ['issue', 'reopen', n]);
  else if (state) gh(dir, ['issue', 'edit', n, '--add-label', state]);
}
