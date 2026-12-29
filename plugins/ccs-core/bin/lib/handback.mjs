// What a contained run sends back is untrusted: only ccs/* branches, the ledger, logs and batch state are taken.
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, lstatSync, copyFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as G from './git.mjs';

const REF = /^refs\/heads\/ccs\/[A-Za-z0-9][A-Za-z0-9._-]*$/;

export async function refsUnder(repo, prefix) {
  const out = await G.gitOut(repo, ['for-each-ref', '--format=%(refname) %(objectname)', prefix]) || '';
  return new Map(out.split('\n').filter(Boolean).map(l => l.split(' ')));
}

// ccs/* branches a person has checked out: a run's work could not be applied to them.
export async function foreignCheckouts(repo) {
  const out = [];
  let wt = null;
  for (const l of (await G.gitOut(repo, ['worktree', 'list', '--porcelain']) || '').split('\n')) {
    if (l.startsWith('worktree ')) wt = l.slice(9);
    if (l.startsWith('branch refs/heads/ccs/') && !resolve(wt).includes(join('.ccs', 'worktrees'))) out.push({ branch: l.slice(18), wt });
  }
  return out;
}

// `sent` is what each branch pointed at when the run started. A branch changed here meanwhile is not overwritten.
export async function importBranches(repo, bundle, sent, runId, secrets = []) {
  const inbox = `refs/ccs-incoming/${runId}`;
  const r = await G.git(repo, ['-c', 'fetch.fsckObjects=true', 'fetch', '-q', '--no-tags', bundle, `+refs/heads/ccs/*:${inbox}/*`]);
  if (r.code !== 0) throw new Error(`could not read the returned branches: ${r.stderr.trim()}`);
  const checkedOut = new Map();
  let wt = null;
  for (const l of (await G.gitOut(repo, ['worktree', 'list', '--porcelain']) || '').split('\n')) {
    if (l.startsWith('worktree ')) wt = l.slice(9);
    if (l.startsWith('branch ')) checkedOut.set(l.slice(7), wt);
  }
  const updated = [], kept = [], backups = [], held = [];
  for (const [ref, sha] of await refsUnder(repo, inbox)) {
    const name = `refs/heads/ccs/${ref.slice(inbox.length + 1)}`;
    if (!REF.test(name)) continue;
    const now = (await refsUnder(repo, name)).get(name);
    if (now === sha) { await G.git(repo, ['update-ref', '-d', ref]); continue; }
    if (await mentions(repo, ref, now, secrets)) { // kept apart: these must never be offered for merging
      const quarantine = ref.replace('refs/ccs-incoming/', 'refs/ccs-held/');
      await G.git(repo, ['update-ref', quarantine, sha]); await G.git(repo, ['update-ref', '-d', ref]);
      held.push({ branch: name.slice(11), incoming: quarantine }); continue;
    }
    let free = !checkedOut.has(name);
    // a clean worktree an earlier host run left behind can simply go
    if (!free && resolve(checkedOut.get(name)).includes(join('.ccs', 'worktrees')) && !(await G.dirtyFiles(checkedOut.get(name))).length)
      free = (await G.git(repo, ['worktree', 'remove', '--force', checkedOut.get(name)])).code === 0;
    if (now !== sent.get(name) || !free) { kept.push({ branch: name.slice(11), incoming: ref }); continue; }
    if (now && (await G.git(repo, ['merge-base', '--is-ancestor', now, sha])).code !== 0) { // never lose the old commits
      const backup = `refs/ccs-backup/${name.slice('refs/heads/ccs/'.length)}-${runId}`;
      if ((await G.git(repo, ['update-ref', backup, now])).code !== 0) { kept.push({ branch: name.slice(11), incoming: ref }); continue; }
      backups.push({ branch: name.slice(11), backup });
    }
    const u = await G.git(repo, ['update-ref', name, sha, now || '0'.repeat(40)]);
    if (u.code !== 0) { kept.push({ branch: name.slice(11), incoming: ref }); continue; }
    await G.git(repo, ['update-ref', '-d', ref]);
    updated.push(name.slice(11));
  }
  return { updated, kept, backups, held };
}

// Whether any commit this would add contains one of the secrets, even one a later commit removed.
async function mentions(repo, ref, have, secrets) {
  for (const s of secrets.filter(x => x && x.length >= 12)) {
    const r = await G.git(repo, ['log', '--format=%H', '-1', '-S', s, ref, ...(have ? [`^${have}`] : ['--not', '--branches', '--remotes'])]);
    if (r.code !== 0 || r.stdout.trim()) return true;
  }
  return false;
}

// Regular files with plain names only: a symlink in the output could point anywhere on the host.
export function copyRecords(from, to, depth = 4) {
  if (!existsSync(from) || !lstatSync(from).isDirectory()) return;
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    if (!/^[\w][\w.-]*$/.test(name)) continue;
    const s = lstatSync(join(from, name));
    if (s.isFile()) copyFileSync(join(from, name), join(to, name));
    else if (s.isDirectory() && depth > 0) copyRecords(join(from, name), join(to, name), depth - 1);
  }
}

export function importState(file, repo, base) {
  let s; try { if (!lstatSync(file).isFile()) return false; s = JSON.parse(readFileSync(file, 'utf8')); } catch { return false; }
  if (!/^ccs\/batch-[\w.-]+$/.test(s?.branch || '') || s.base !== base) return false;
  const leftOut = Object.fromEntries(Object.entries(s.leftOut || {}).filter(([k, v]) => /^[\w.-]+$/.test(k) && typeof v === 'string'));
  mkdirSync(join(repo, '.ccs'), { recursive: true });
  const sha = x => /^[0-9a-f]{40,64}$/.test(x);
  const ranges = Object.fromEntries(Object.entries(s.ranges || {}).filter(([k, v]) => /^[\w.-]+$/.test(k) && Array.isArray(v))
    .map(([k, v]) => [k, v.filter(r => Array.isArray(r) && r.length === 2 && r.every(sha))]));
  writeFileSync(join(repo, '.ccs', 'batch.json'), JSON.stringify({ branch: s.branch, base, leftOut, ranges, removed: [s.removed || []].flat().filter(x => typeof x === 'string' && /^[\w.-]+$/.test(x)) }, null, 2));
  return true;
}
