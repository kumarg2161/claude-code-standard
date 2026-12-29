#!/usr/bin/env node
// Raise ONE pull request for the batch branch that overnight runs built. Run by a person (or /ccs after they confirm).
//   node ccs-pr.mjs [--repo <root>] [--summary] [--accept-sensitive] [--accept-partial]
// Pushing can already start workflows, so changes to files that run on their own need a person first.
// --summary prints what would be raised and changes nothing. Never force-pushes, never merges.
import { writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as G from './lib/git.mjs';
import { run, tail } from './lib/proc.mjs';
import { readState, pendingFeatures } from './lib/batch.mjs';
import { waitingOnHuman } from './lib/tasks.mjs';
import { parseVerdict } from './lib/review.mjs';
import { syncBatch } from './lib/sync.mjs';

const die = (msg, code = 1) => { console.error(msg); process.exit(code); };
const round = path => Number((path.match(/round(\d+)/) || [])[1] || 0);
// Model text: no mentions, and a code span cut off by the length limit is closed.
const quiet = s => { const t = s.replace(/@/g, '@\u200b'); return (t.split('`').length % 2 ? t : `${t}\``); };

const SCAN = resolve(dirname(fileURLToPath(import.meta.url)), '../hooks/scan-secrets.sh');
// Files that can execute, or steer an agent, merely by being pushed or checked out.
const SENSITIVE = /(^|\/)(\.github|\.claude|\.husky|\.vscode|\.devcontainer)\/|(^|\/)(\.mcp\.json|\.npmrc|\.yarnrc\.yml|\.pnpmfile\.cjs|CLAUDE\.md|AGENTS\.md|lefthook\.yml|\.gitmodules)$/;

async function sensitive(repo, range, branch) {
  const r = await G.git(repo, ['-c', 'core.quotePath=false', 'log', '--format=', '--name-only', '--no-renames', range]);
  if (r.code !== 0) die(`could not list what ${branch} changes: ${tail(r.stderr, 3)}`);
  // .claude/verify.json and ccs-run.json are the toolkit's own, and the gate already holds changes to the first.
  return [...new Set(r.stdout.split('\n').filter(f => SENSITIVE.test(f)))].sort();
}

// Unattended runs have no database, so this code has only met fakes.
const DATABASE = /(^|\/)(migrations?|prisma|drizzle)\/|\.(sql|prisma)$|(repositor(y|ies)|\.repo)\.[cm]?[jt]s$|(^|\/)repositor(y|ies)\/|(^|\/)db\/.*\.[cm]?[jt]s$/i;

async function describe(repo, state, features) {
  const titles = [], sections = [];
  for (const { feature, tasks } of features) {
    const spec = await G.showFile(repo, state.branch, `specs/${feature}/spec.md`) || '';
    const title = (spec.match(/^# Feature Spec:\s*(.+)$/m) || [, feature])[1].trim();
    titles.push(title);
    const reviews = (await G.gitOut(repo, ['ls-tree', '--name-only', state.branch, `specs/${feature}/review/`]) || '').split('\n').filter(Boolean).sort((a, b) => round(a) - round(b));
    const findings = reviews.length ? parseVerdict(await G.showFile(repo, state.branch, reviews.at(-1))).findings : [];
    // Code committed after the last review has not been judged by it, and may have fixed what it lists.
    const at = reviews.length ? await G.gitOut(repo, ['log', '-1', '--format=%H', state.branch, '--', reviews.at(-1)]) : null;
    const later = at ? await G.gitOut(repo, ['log', '--format=%h', `${at}..${state.branch}`, '--', '.', ':(exclude)specs']) : '';
    const waiting = waitingOnHuman(tasks), human = tasks.filter(t => !t.done && waiting.has(t.id));
    const open = tasks.filter(t => !t.done && !waiting.has(t.id));
    sections.push([`## ${title} (\`specs/${feature}\`)`, '', ...tasks.map(t => `- [${t.done ? 'x' : ' '}] ${t.id} ${t.title}`),
      ...(human.length ? ['', `**Left for a person:** ${human.map(t => `${t.id}${t.reason ? ` (${t.reason})` : ''}`).join(', ')}`] : []),
      ...(open.length ? ['', `**NOT FINISHED:** ${open.map(t => t.id).join(', ')}`] : []),
      ...(findings.length ? ['', later ? '**Findings of the last review** (code changed after it, so some may be fixed; the changes since were not reviewed by the run):' : '**Open review findings:**', ...findings.slice(0, 20).map(x => `- ${x.id} ${x.severity} \`${quiet(x.location)}\`: ${quiet(x.issue)}`),
        ...(findings.length > 20 ? [`- and ${findings.length - 20} more`] : [])] : []),
      ...(reviews.length ? ['', `Independent review: \`${reviews.at(-1)}\``] : [])].join('\n'));
  }
  const included = new Set(features.map(f => f.feature));
  const leftOut = Object.entries(state.leftOut || {});
  // Work in the batch that the runner did not accept: a later task failed, or something other than the runner put it there.
  const partial = leftOut.filter(([f]) => included.has(f)).map(([f, why]) => `${f}: ${why}`);
  const title = titles.length === 1 ? titles[0] : `Overnight batch: ${titles.join(', ')}`;
  const body = [`Built by unattended runs on \`${state.branch}\`. ${state.removed?.length ? `WARNING: ${state.removed.join(', ')} was removed from this batch afterwards, and what is left was not re-tested.` : partial.length ? 'WARNING: some work here was NOT accepted by the run; see the end.' : 'Each feature passed its tests and an independent review by a fresh session.'}`,
    ...sections,
    ...(leftOut.length ? [`## Left out by the run\n\n${leftOut.map(([f, why]) => `- \`${f}\`${included.has(f) ? ' (**partly in this PR**)' : ''}: ${why}`).join('\n')}`] : [])].join('\n\n');
  return { title: title.length > 200 ? `${title.slice(0, 197)}...` : title, body, partial };
}

// Approved specs are committed locally, so how the PR is merged decides whether the next pull of base is clean.
const tip = base => console.log(`Merge it with a merge commit if you can, then pull ${base}. After a squash merge use: git pull --no-rebase -X theirs`);

async function main() {
  const a = process.argv.slice(2);
  const i = a.indexOf('--repo');
  const repo = await G.toplevel(resolve(i >= 0 ? a[i + 1] : process.cwd()));
  if (!repo) die('not inside a git repository', 2);
  const state = readState(repo);
  const waiting = state && await G.branchExists(repo, state.branch) ? await pendingFeatures(repo, state.base, state.branch) : [];
  const stray = (await G.gitOut(repo, ['for-each-ref', '--format=%(refname)', 'refs/ccs-incoming']) || '').split('\n').filter(Boolean);
  if (stray.length) console.log(`Results of a run that were not applied (merge or delete them):\n${stray.map(r => `  ${r}`).join('\n')}\n`);
  if (!waiting.length) { console.log('No batch is waiting for a PR.'); return; }
  const { branch, base } = state;
  if (!branch.startsWith('ccs/batch-') || branch === base) die(`refusing to push ${branch}: only ccs/batch-* branches`);
  const summary = a.includes('--summary');
  // Everything the push would add to GitHub is judged against what is on GitHub, not against the local base:
  // approved specs and setup commits sit there unpushed and travel with the PR.
  const hasOrigin = !!await G.gitOut(repo, ['remote', 'get-url', 'origin']);
  if (!summary) {
    if (!hasOrigin) die('no "origin" remote to push to');
    const f = await G.git(repo, ['fetch', '-q', 'origin', base], { timeoutMs: 180000 });
    if (f.code !== 0) die(`not pushed: could not fetch ${base} from origin, so what would be pushed cannot be checked: ${tail(f.stderr, 3)}`);
    const s = await syncBatch(repo);
    if (!s.ok) die(`not pushed: ${s.message}`);
    if (s.message) console.log(s.message);
  }
  const upstream = await G.gitOut(repo, ['rev-parse', '-q', '--verify', `refs/remotes/origin/${base}`]) ? `origin/${base}` : base;
  const range = `${upstream}..${branch}`;
  const local = upstream === base ? [] : (await G.gitOut(repo, ['log', '--format=%h %s', `${upstream}..${base}`]) || '').split('\n').filter(Boolean);
  const described = await describe(repo, state, waiting);
  const { title } = described;
  const risky = await sensitive(repo, range, branch);
  const changed = (await G.gitOut(repo, ['-c', 'core.quotePath=false', 'diff', '--name-only', `${upstream}...${branch}`]) || '').split('\n');
  const data = changed.filter(f => DATABASE.test(f) && !/^specs\//.test(f) && !/\.(test|spec)\./.test(f));
  const body = [described.body,
    data.length ? `## Database code was not run against a real database\n\nTest these against one before merging:\n${data.slice(0, 20).map(f => `- \`${f}\``).join('\n')}` : null,
    local.length ? `## Also in this PR\n\nCommits on your local \`${base}\` that are not on GitHub yet:\n${local.slice(0, 30).map(l => `- ${quiet(l)}`).join('\n')}` : null,
    risky.length ? `## Check these first\n\nFiles that can run or steer tools by themselves:\n${risky.map(f => `- \`${f}\``).join('\n')}` : null].filter(Boolean).join('\n\n');
  if (summary) { console.log(`Batch ${branch} -> ${base}\nTitle: ${title}\n\n${body}`); return; }

  const scan = await run('bash', [SCAN, 'history', range], { cwd: repo, timeoutMs: 120000, graceMs: 1000 });
  if (scan.code !== 0) die(`not pushed: possible secrets in the commits that would be pushed with ${branch}\n${scan.stdout || scan.stderr}\nRemove them from history, or add 'pragma: allowlist secret' to a false positive.`);
  if (described.partial.length && !a.includes('--accept-partial'))
    die(`not pushed: the batch holds work the run did not accept:\n  ${described.partial.join('\n  ')}\nFinish it with another run, or check the commits and run again with --accept-partial.`);
  if (risky.length && !a.includes('--accept-sensitive'))
    die(`not pushed: ${branch} changes files that can run by themselves:\n  ${risky.join('\n  ')}\nRead them (git diff ${upstream}...${branch}), then run again with --accept-sensitive.`);

  const bodyFile = join(repo, '.ccs', 'batch-pr-body.md'); writeFileSync(bodyFile, body);
  const gh = args => run('gh', args, { cwd: repo, timeoutMs: 60000, graceMs: 1000 });
  const list = await gh(['pr', 'list', '--head', branch, '--state', 'all', '--json', 'url,state,headRefOid']);
  if (list.code !== 0) die(`gh pr list failed: ${tail(list.stderr, 3)}`);
  const prs = JSON.parse(list.stdout || '[]');
  const open = prs.find(p => p.state === 'OPEN');
  const head = await G.gitOut(repo, ['rev-parse', branch]);
  const merged = prs.find(p => p.state === 'MERGED' && p.headRefOid === head);
  if (!open && merged) die(`already merged: ${merged.url}. Pull ${base} so the next run starts a new batch.`);
  const push = await G.git(repo, ['push', '-u', 'origin', branch], { timeoutMs: 180000 });
  if (push.code !== 0) die(`push failed: ${tail(push.stderr, 3)}`);
  if (open) {
    const r = await gh(['pr', 'edit', open.url, '--title', title, '--body-file', bodyFile]);
    if (r.code !== 0) die(`gh pr edit failed: ${tail(r.stderr, 3)}`);
    console.log(`Updated ${open.url}`); tip(base); return;
  }
  const r = await gh(['pr', 'create', '--base', base, '--head', branch, '--title', title, '--body-file', bodyFile]);
  if (r.code !== 0) die(`gh pr create failed: ${tail(r.stderr, 3)}`);
  console.log(`Opened ${(r.stdout.match(/https?:\/\/\S+/g) || []).pop() || ''}`);
  tip(base);
}

main().catch(e => die(e.stack || String(e)));
