#!/usr/bin/env node
// Take a feature out of the waiting batch: drop it for good, or clear it so the next run builds it again.
//   node ccs-drop.mjs <NNN> [--redo] [--repo <root>]
// Nothing is deleted without a copy under refs/ccs-backup/. Never pushes.
import { readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as G from './lib/git.mjs';
import { tail } from './lib/proc.mjs';
import { takeLock } from './lib/lock.mjs';
import { readState, writeState, featureDirs, pendingFeatures } from './lib/batch.mjs';

const die = (msg, code = 1) => { console.error(msg); process.exit(code); };

async function main() {
  const a = process.argv.slice(2);
  const i = a.indexOf('--repo');
  const redo = a.includes('--redo');
  const number = a.find(x => /^\d{3,}/.test(x));
  if (!number) die('usage: ccs-drop.mjs <NNN> [--redo] [--repo <root>]', 2);
  const repo = await G.toplevel(resolve(i >= 0 ? a[i + 1] : process.cwd()));
  if (!repo) die('not inside a git repository', 2);
  takeLock(repo);
  const base = await G.gitOut(repo, ['branch', '--show-current']);
  const state = readState(repo);
  const feature = (await featureDirs(repo, 'HEAD')).find(d => d === number || d.startsWith(`${number.split('-')[0]}-`));
  if (!feature) die(`no feature ${number} under specs/`);
  if (state && state.base !== base) die(`switch to ${state.base} first`);
  const specPath = join(repo, 'specs', feature, 'spec.md');
  if (await G.gitOut(repo, ['status', '--porcelain', '--', `specs/${feature}`])) die(`commit or discard your changes under specs/${feature} first`);

  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const backup = async (branch, name) => {
    const r = await G.git(repo, ['update-ref', `refs/ccs-backup/${name}-${stamp}`, branch]);
    if (r.code !== 0) die(`could not back up ${branch}: ${tail(r.stderr, 3)}`);
    console.log(`${branch} is kept at refs/ccs-backup/${name}-${stamp}`);
  };
  const removeWorktree = async dir => {
    if (!existsSync(dir)) return;
    if ((await G.dirtyFiles(dir)).length) die(`${dir} has uncommitted changes; commit or remove them first`);
    const r = await G.git(repo, ['worktree', 'remove', '--force', dir]);
    if (r.code !== 0) die(`could not remove ${dir}: ${tail(r.stderr, 3)}`);
  };

  const batch = state && await G.branchExists(repo, state.branch) ? state.branch : null;
  const waiting = batch ? await pendingFeatures(repo, base, batch) : [];
  const mine = !!batch && (waiting.some(f => f.feature === feature) || !!state.ranges?.[feature]?.length);
  const others = waiting.filter(f => f.feature !== feature);

  if (mine && others.length) { // revert only this feature's own commits
    const commits = [];
    for (const [before, after] of [...(state.ranges?.[feature] || [])].reverse()) {
      const out = await G.gitOut(repo, ['rev-list', '--no-merges', '--first-parent', `${before}..${after}`, `^${base}`]);
      commits.push(...(out || '').split('\n').filter(Boolean));
    }
    if (!commits.length) die(`${batch} holds ${feature} with others, and which commits are its own was not recorded. Remove them by hand in a worktree of ${batch}.`);
    const wt = join(repo, '.ccs', 'worktrees', 'batch');
    if (!existsSync(wt)) { const r = await G.git(repo, ['worktree', 'add', wt, batch]); if (r.code !== 0) die(`worktree add failed: ${tail(r.stderr, 3)}`); }
    if ((await G.dirtyFiles(wt)).length || await G.gitOut(wt, ['branch', '--show-current']) !== batch) die(`${wt} is not a clean checkout of ${batch}`);
    await backup(batch, batch.slice(4));
    const before = await G.head(wt);
    const r = await G.git(wt, ['revert', '--no-edit', ...commits]);
    if (r.code !== 0) {
      await G.git(wt, ['revert', '--abort']); await G.resetHard(wt, before);
      die(`could not remove ${feature} without a conflict: a later feature builds on it. Nothing was changed. Drop that one first, or revert by hand in ${wt}.`);
    }
    console.log(`Removed ${commits.length} commit(s) of ${feature} from ${batch}. A PR already open for it changes when you raise it again.`);
  } else if (mine) {
    await removeWorktree(join(repo, '.ccs', 'worktrees', 'batch'));
    await backup(batch, batch.slice(4));
    const r = await G.git(repo, ['branch', '-D', batch]);
    if (r.code !== 0) die(`could not remove ${batch}: ${tail(r.stderr, 3)}`);
    rmSync(join(repo, '.ccs', 'batch.json'), { force: true });
    console.log(`${batch} held only this feature and was removed locally. Close its PR, if it has one.`);
  }

  const branch = `ccs/${feature}`;
  if (await G.branchExists(repo, branch)) {
    await removeWorktree(join(repo, '.ccs', 'worktrees', feature));
    await backup(branch, feature);
    const r = await G.git(repo, ['branch', '-D', branch]);
    if (r.code !== 0) die(`could not remove ${branch}: ${tail(r.stderr, 3)}`);
  }
  const left = readState(repo);
  if (left) { delete left.leftOut?.[feature]; delete left.ranges?.[feature]; writeState(repo, left); }

  if (redo) console.log(`${feature} is cleared. It stays APPROVED, so the next run builds it again. Change its spec first if it was wrong.`);
  else {
    const spec = readFileSync(specPath, 'utf8');
    writeFileSync(specPath, spec.replace(/^(- \*\*Status:\*\*\s*)[A-Z-]+/m, '$1DROPPED'));
    const c = await G.git(repo, ['commit', '-q', '-m', `docs(spec): drop ${feature}`, '--', `specs/${feature}/spec.md`]);
    if (c.code !== 0) die(`marked DROPPED but could not commit: ${tail(c.stderr || c.stdout, 3)}`);
    console.log(`${feature} is marked DROPPED and committed on ${base}.`);
  }
}

main().catch(e => die(e.stack || String(e)));
