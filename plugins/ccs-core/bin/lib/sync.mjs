// Bring what others pushed to the batch branch on origin into the local one, so it is neither lost nor in the way.
import { rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as G from './git.mjs';
import { readState } from './batch.mjs';
import { tail } from './proc.mjs';

// { ok, message }. ok=false means a person has to act (or origin could not be asked: `offline`).
export async function syncBatch(repo) {
  const branch = readState(repo)?.branch;
  if (!branch || !await G.branchExists(repo, branch) || !await G.gitOut(repo, ['remote', 'get-url', 'origin'])) return { ok: true };
  const ls = await G.git(repo, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], { timeoutMs: 60000 });
  if (ls.code !== 0) return { ok: false, offline: true, message: `could not ask origin about ${branch}: ${tail(ls.stderr, 3)}` };
  if (!ls.stdout.trim()) return { ok: true };
  const f = await G.git(repo, ['fetch', '-q', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], { timeoutMs: 180000 });
  if (f.code !== 0) return { ok: false, offline: true, message: `could not fetch ${branch}: ${tail(f.stderr, 3)}` };
  const theirs = await G.gitOut(repo, ['rev-parse', `refs/remotes/origin/${branch}`]);
  const ancestor = async (a, b) => (await G.git(repo, ['merge-base', '--is-ancestor', a, b])).code === 0;
  if (await ancestor(theirs, branch)) return { ok: true };

  let wt = null, at = null;
  for (const l of (await G.gitOut(repo, ['worktree', 'list', '--porcelain']) || '').split('\n')) {
    if (l.startsWith('worktree ')) at = l.slice(9);
    if (l === `branch refs/heads/${branch}`) wt = at;
  }
  const temporary = !wt;
  if (temporary) {
    wt = join(repo, '.ccs', 'worktrees', 'sync');
    rmSync(wt, { recursive: true, force: true }); await G.git(repo, ['worktree', 'prune']);
    const a = await G.git(repo, ['worktree', 'add', wt, branch]);
    if (a.code !== 0) return { ok: false, message: `could not check out ${branch}: ${tail(a.stderr, 3)}` };
  } else if (!resolve(wt).includes(join('.ccs', 'worktrees')) || (await G.dirtyFiles(wt)).length) {
    return { ok: false, message: `origin has new commits on ${branch}, which is checked out in ${wt}: run git pull there, then try again` };
  }
  const r = await G.git(wt, ['merge', '--no-edit', '-q', `refs/remotes/origin/${branch}`]);
  if (r.code !== 0) {
    await G.git(wt, ['merge', '--abort']);
    if (temporary) await G.git(repo, ['worktree', 'remove', '--force', wt]);
    return { ok: false, message: `origin/${branch} conflicts with your copy. Merge it by hand (git worktree add <dir> ${branch}; git merge origin/${branch}), then try again` };
  }
  if (temporary) await G.git(repo, ['worktree', 'remove', '--force', wt]);
  return { ok: true, message: `took in new commits from origin/${branch}` };
}
