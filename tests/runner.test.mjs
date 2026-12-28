// Integration tests: real ccs-run.mjs + real git + fake claude/gh. No network, no spend.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync, readdirSync, chmodSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readLedger } from '../plugins/ccs-core/bin/lib/ledger.mjs';
import { summarize } from '../plugins/ccs-core/bin/lib/summarize.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const RUN = join(here, '../plugins/ccs-core/bin/ccs-run.mjs');
const PR = join(here, '../plugins/ccs-core/bin/ccs-pr.mjs');
const FAKE = join(here, 'fixtures/fake-claude.mjs');
const GHDIR = mkdtempSync(join(tmpdir(), 'fakegh-')); 
writeFileSync(join(GHDIR, 'gh'), `#!/bin/sh\nexec node ${join(here, 'fixtures/fake-gh.mjs')} "$@"\n`); chmodSync(join(GHDIR, 'gh'), 0o755);

const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
const TASKS = `# Tasks: Demo
## Phase 1: Setup
- [ ] T001 [setup] [shared] Scaffold
      AC: AC-1.1 ok | check: npm run test
      deps: none        autonomy: auto
## Phase 3: User Story 1 (P1)
- [ ] T002 [US1] [api] Add endpoint
      AC: AC-2.1 ok | check: npm run test
      AC: AC-2.2 (negative) health still ok | check: npm run test
      deps: T001        autonomy: auto
- [ ] T003 [US1] [web] Signup form
      AC: AC-3.1 renders | check: npm run test
      deps: T002        autonomy: human (reason: visual design)
- [ ] T004 [US1] [api] After the form
      AC: AC-4.1 ok | check: npm run test
      deps: T003        autonomy: auto
`;

function makeRepo({ tasks = TASKS, status = 'APPROVED', withOrigin = false } = {}) {
  const d = mkdtempSync(join(tmpdir(), 'ccs-e2e-')); 
  g(d, 'init', '-q', '-b', 'main'); g(d, 'config', 'user.email', 't@t'); g(d, 'config', 'user.name', 't');
  writeFileSync(join(d, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node test.js' } }));
  writeFileSync(join(d, 'test.js'), 'process.exit(0)\n');
  mkdirSync(join(d, '.specify/memory'), { recursive: true }); writeFileSync(join(d, '.specify/memory/constitution.md'), '# Constitution\n');
  mkdirSync(join(d, 'specs/001-demo/contracts'), { recursive: true });
  writeFileSync(join(d, 'specs/001-demo/spec.md'), `# Feature Spec: Demo feature\n\n- **Status:** ${status}\n- **FR-001:** MUST do it\n`);
  writeFileSync(join(d, 'specs/001-demo/plan.md'), '# Plan\n'); writeFileSync(join(d, 'specs/001-demo/tasks.md'), tasks);
  g(d, 'add', '-A'); g(d, 'commit', '-q', '-m', 'init');
  let origin = null;
  if (withOrigin) { origin = mkdtempSync(join(tmpdir(), 'ccs-origin-')); g(origin, 'init', '-q', '--bare', '-b', 'main'); g(d, 'remote', 'add', 'origin', origin); g(d, 'push', '-q', 'origin', 'main'); }
  return { d, origin };
}

function runner(repo, extra = [], env = {}) {
  const logs = { claude: join(repo, '..', `claude-${Date.now()}.log`), gh: join(repo, '..', `gh-${Date.now()}.log`) };
  const p = spawn('node', [RUN, '--repo', repo, '--claude-bin', FAKE, '--no-install', '--no-auto-plugin-dirs', ...extra], {
    cwd: repo, env: { ...process.env, PATH: `${GHDIR}:${process.env.PATH}`, FAKE_LOG: logs.claude, FAKE_GH_LOG: logs.gh, ...env } });
  let out = ''; p.stdout.on('data', x => out += x); p.stderr.on('data', x => out += x);
  const done = new Promise(r => p.on('close', code => r({ code, out })));
  return { p, done, logs };
}
const ledgerOf = repo => { const runs = join(repo, '.ccs/runs'); const id = readdirSync(runs).sort().pop(); return readLedger(join(runs, id, 'ledger.jsonl')); };
const statusOf = (s, id) => s.features[0].tasks.find(t => t.id === id);

test('happy path: isolation, per-task commits, human + dependent skipped, review, report, main untouched', async () => {
  const { d } = makeRepo(); const mainHead = g(d, 'rev-parse', 'main');
  const { done } = runner(d, ['--budget-usd', '10']); const r = await done;
  assert.equal(r.code, 0, r.out);
  const s = summarize(ledgerOf(d));
  assert.equal(statusOf(s, 'T001').status, 'DONE'); assert.equal(statusOf(s, 'T002').status, 'DONE');
  assert.equal(statusOf(s, 'T003').status, 'SKIPPED-HUMAN'); assert.equal(statusOf(s, 'T004').status, 'NOT-STARTED');
  assert.equal(s.features[0].reviews[0].verdict, 'APPROVED');
  assert.equal(g(d, 'rev-parse', 'main'), mainHead, 'main branch must not move');
  assert.ok(!existsSync(join(d, 'src')), 'main checkout files untouched');
  const log = g(d, 'log', '--format=%s', 'ccs/001-demo');
  assert.match(log, /feat\(api\): implement T001/); assert.match(log, /chore\(tasks\): mark T002 done/); assert.match(log, /docs\(review\)/);
  assert.match(readFileSync(join(d, '.ccs/worktrees/001-demo/specs/001-demo/tasks.md'), 'utf8'), /- \[x\] T001/);
  assert.ok(existsSync(join(d, '.ccs/worktrees/001-demo/specs/001-demo/review/pr-review-round1.md')));
  const html = readFileSync(join(d, 'ccs-reports/latest.html'), 'utf8');
  assert.match(html, /Autonomous run report/); assert.match(html, /T003/); assert.ok(s.run.spentUsd > 0);
  assert.equal(g(d, 'status', '--porcelain'), '', 'reports and scratch must be git-ignored in the main checkout');
});

test('fail then pass retries with a fresh session; three failures end FAILED and the tree stays clean', async () => {
  const { d } = makeRepo();
  const beh = JSON.stringify({ T001: ['fail', 'pass'], T002: ['fail', 'fail', 'fail'] });
  const { done, logs } = runner(d, ['--budget-usd', '10'], { FAKE_BEHAVIOR: beh }); const r = await done;
  assert.equal(r.code, 0, r.out);
  const s = summarize(ledgerOf(d));
  assert.equal(statusOf(s, 'T001').status, 'DONE'); assert.equal(statusOf(s, 'T001').attempts.length, 2);
  assert.equal(statusOf(s, 'T002').status, 'FAILED'); assert.equal(statusOf(s, 'T002').attempts.length, 3);
  assert.match(statusOf(s, 'T002').error, /verification verdict: FAIL/);
  assert.equal(statusOf(s, 'T004').status, 'NOT-STARTED');
  const wt = join(d, '.ccs/worktrees/001-demo');
  assert.equal(g(wt, 'status', '--porcelain'), '', 'worktree clean after a failed task');
  assert.ok(existsSync(join(wt, '.ccs/retry/T001.md')), 'retry evidence handed to the next session');
  const calls = readFileSync(logs.claude, 'utf8').trim().split('\n').map(JSON.parse).filter(c => c.prompt.startsWith('CCS-RUN-TASK'));
  assert.ok(calls.some(c => c.prompt.includes('retry=.ccs/retry/T001.md')));
  assert.ok(calls.every(c => !c.unexpanded), 'step files are sent with placeholders filled in');
  for (const c of calls) { const f = c.argv; assert.ok(f.includes('--permission-prompts') && f.includes('none')); assert.ok(f.includes('--max-budget-usd')); assert.ok(!f.includes('--bare'), 'hooks must stay on'); assert.ok(!f.includes('--resume')); assert.equal(c.cwd.endsWith('001-demo'), true); }
});

test('BLOCKED task is not retried, reason recorded, dependants not started', async () => {
  const { d } = makeRepo();
  const { done } = runner(d, [], { FAKE_BEHAVIOR: JSON.stringify({ T001: ['blocked'] }) }); const r = await done;
  assert.equal(r.code, 0, r.out);
  const s = summarize(ledgerOf(d));
  assert.equal(statusOf(s, 'T001').status, 'BLOCKED'); assert.equal(statusOf(s, 'T001').attempts.length, 1);
  assert.match(statusOf(s, 'T001').reason, /Need a decision/);
  assert.equal(statusOf(s, 'T002').status, 'NOT-STARTED');
  assert.equal(g(join(d, '.ccs/worktrees/001-demo'), 'status', '--porcelain'), '');
});

test('budget stop: stops starting work, records stop reason, still writes the report', async () => {
  const { d } = makeRepo();
  const { done } = runner(d, ['--budget-usd', '0.8'], { FAKE_COST: '0.5' }); const r = await done;
  const s = summarize(ledgerOf(d));
  assert.equal(s.run.stopReason, 'budget'); assert.equal(s.run.status, 'stopped');
  assert.equal(statusOf(s, 'T001').status, 'DONE'); assert.equal(statusOf(s, 'T002').status, 'NOT-STARTED');
  assert.match(statusOf(s, 'T002').reason, /budget/);
  assert.match(readFileSync(join(d, 'ccs-reports/latest.html'), 'utf8'), /stop reason: <strong>budget/);
});

test('SIGTERM mid-task: child killed, report still produced, run marked aborted', async () => {
  const { d } = makeRepo();
  const { p, done } = runner(d, [], { FAKE_BEHAVIOR: JSON.stringify({ T001: ['slow'] }) });
  await new Promise(r => setTimeout(r, 2500)); p.kill('SIGTERM');
  const r = await done;
  assert.equal(r.code, 130, r.out);
  assert.ok(existsSync(join(d, 'ccs-reports/latest.html')), 'report must exist after SIGTERM');
  const ev = ledgerOf(d); assert.equal(ev.at(-1).ev, 'run_end'); assert.equal(ev.at(-1).status, 'aborted');
  assert.match(readFileSync(join(d, 'ccs-reports/latest.html'), 'utf8'), /signal:SIGTERM/);
});

test('unapproved spec is skipped and reported; dry run creates no worktree and no sessions', async () => {
  const a = makeRepo({ status: 'CLARIFIED' });
  assert.equal((await runner(a.d, []).done).code, 0);
  const s = summarize(ledgerOf(a.d)); assert.equal(s.features[0].status, 'SKIPPED'); assert.match(s.features[0].skippedReason, /not APPROVED/);
  assert.ok(!existsSync(join(a.d, '.ccs/worktrees')));

  const b = makeRepo(); const { done, logs } = runner(b.d, ['--dry-run']);
  assert.equal((await done).code, 0);
  assert.ok(!existsSync(join(b.d, '.ccs/worktrees'))); assert.ok(!existsSync(logs.claude), 'no agent session in a dry run');
  assert.equal(summarize(ledgerOf(b.d)).counts['SKIPPED-HUMAN'], 1);
  assert.ok(existsSync(join(b.d, 'ccs-reports/latest.html')));
});

test('fix loop: CHANGES-REQUIRED -> fresh fix session -> re-review in a new session', async () => {
  const { d } = makeRepo();
  const { done, logs } = runner(d, ['--budget-usd', '10'], { FAKE_REVIEW: JSON.stringify(['changes', 'approved']) });
  assert.equal((await done).code, 0);
  const s = summarize(ledgerOf(d)); const rv = s.features[0].reviews;
  assert.equal(rv.length, 2); assert.equal(rv[0].verdict, 'CHANGES-REQUIRED'); assert.equal(rv[0].counts.HIGH, 1); assert.equal(rv[1].verdict, 'APPROVED');
  const calls = readFileSync(logs.claude, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(calls.some(c => c.prompt.startsWith('CCS-RUN-FIX') && !c.unexpanded));
  const reviews = calls.filter(c => c.prompt.startsWith('Review the feature branch'));
  assert.equal(reviews.length, 2); for (const c of reviews) { assert.ok(!c.argv.includes('--resume') && !c.argv.includes('--continue')); assert.ok(c.argv.includes('--no-session-persistence')); }
});

const callsOf = file => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse) : []);
const ALL_AUTO = TASKS.replace('autonomy: human (reason: visual design)', 'autonomy: auto');
const oneTask = id => `# Tasks\n## Phase 1: Setup\n- [ ] ${id} [setup] [shared] Work ${id}\n      AC: AC-1.1 ok | check: npm run test\n      deps: none        autonomy: auto\n`;

// Adds APPROVED features to the base branch. Task ids are unique so the fake claude can be steered per feature.
function addFeatures(d, list) {
  for (const [name, id, depends = 'none'] of list) {
    mkdirSync(join(d, 'specs', name), { recursive: true });
    writeFileSync(join(d, 'specs', name, 'spec.md'), `# Feature Spec: ${name}\n\n- **Status:** APPROVED\n- **Depends on:** ${depends}\n`);
    writeFileSync(join(d, 'specs', name, 'plan.md'), '# Plan\n'); writeFileSync(join(d, 'specs', name, 'tasks.md'), oneTask(id));
  }
  g(d, 'add', '-A'); g(d, 'commit', '-q', '-m', 'approve specs');
}
const run = (d, id, env = {}) => runner(d, ['--budget-usd', '20', '--run-id', id], env);
const feature = (d, name) => summarize(ledgerOf(d)).features.find(f => f.feature === name);
const inBranch = (d, ref, path) => { try { g(d, 'cat-file', '-e', `${ref}:${path}`); return true; } catch { return false; } };
const pr = (repo, args = [], env = {}) => {
  const log = join(repo, '..', `gh-pr-${Math.random().toString(36).slice(2)}.log`);
  const p = spawn('node', [PR, '--repo', repo, ...args], { cwd: repo, env: { ...process.env, PATH: `${GHDIR}:${process.env.PATH}`, FAKE_GH_LOG: log, ...env } });
  let out = ''; p.stdout.on('data', x => out += x); p.stderr.on('data', x => out += x);
  return new Promise(r => p.on('close', code => r({ code, out, gh: callsOf(log) })));
};

test('batch: later features build on earlier ones; nothing is pushed and gh is never called', async () => {
  const { d, origin } = makeRepo({ tasks: ALL_AUTO, withOrigin: true });
  addFeatures(d, [['002-next', 'T020', '001']]);
  const mainHead = g(d, 'rev-parse', 'main');
  const { done, logs } = run(d, 'r1'); const r = await done; assert.equal(r.code, 0, r.out);
  assert.equal(feature(d, '001-demo').status, 'IN-BATCH'); assert.equal(feature(d, '002-next').status, 'IN-BATCH');
  assert.ok(inBranch(d, 'ccs/002-next', 'src/T001.txt'), '002 starts with 001 code');
  for (const f of ['src/T001.txt', 'src/T020.txt']) assert.ok(inBranch(d, 'ccs/batch-r1', f), f);
  assert.equal(g(d, 'rev-parse', 'main'), mainHead);
  assert.equal(g(origin, 'branch', '--list', 'ccs/*'), '', 'nothing pushed');
  assert.equal(callsOf(logs.gh).length, 0);
  assert.equal(g(d, 'status', '--porcelain'), '');
});

test('batch: a failed feature is left out, its dependent is skipped, an unrelated one still gets in', async () => {
  const { d } = makeRepo({ tasks: ALL_AUTO });
  addFeatures(d, [['002-bad', 'T020'], ['003-needs-bad', 'T030', '002'], ['004-free', 'T040']]);
  const r = await run(d, 'r1', { FAKE_BEHAVIOR: JSON.stringify({ T020: ['fail', 'fail', 'fail'] }) }).done; assert.equal(r.code, 0, r.out);
  assert.equal(feature(d, '002-bad').status, 'FAILED');
  assert.equal(feature(d, '003-needs-bad').status, 'SKIPPED'); assert.match(feature(d, '003-needs-bad').skippedReason, /depends on 002-bad/);
  assert.equal(feature(d, '004-free').status, 'IN-BATCH');
  assert.ok(g(d, 'branch', '--list', 'ccs/002-bad'), 'branch kept');
  assert.ok(inBranch(d, 'ccs/batch-r1', 'src/T040.txt'));
});

test('batch: a review asking for changes leaves the feature out and keeps its commits local', async () => {
  const { d } = makeRepo({ tasks: ALL_AUTO });
  const r = await run(d, 'r1', { FAKE_REVIEW: JSON.stringify(['changes']) }).done; assert.equal(r.code, 0, r.out);
  assert.equal(feature(d, '001-demo').status, 'LEFT-OUT'); assert.match(feature(d, '001-demo').reason, /CHANGES-REQUIRED/);
  assert.ok(inBranch(d, 'ccs/001-demo', 'src/T001.txt')); assert.ok(!inBranch(d, 'ccs/batch-r1', 'src/T001.txt'));
});

test('batch: a feature with only human tasks open is included, and the reviewer is told about them', async () => {
  const { d } = makeRepo();
  const r = await run(d, 'r1').done; assert.equal(r.code, 0, r.out);
  assert.equal(feature(d, '001-demo').status, 'IN-BATCH');
  assert.ok(inBranch(d, 'ccs/batch-r1', 'src/T002.txt'));
  const { buildReviewPrompt } = await import('../plugins/ccs-core/bin/lib/review.mjs');
  const prompt = await buildReviewPrompt({ wt: join(d, '.ccs/worktrees/001-demo'), feature: '001-demo', base: 'main' });
  assert.match(prompt, /Left for a person[^\n]*\n- T003 Signup form\n- T004 After the form/);
});

test('re-run continues an unmerged batch; after a squash merge it starts a new one', async () => {
  const { d } = makeRepo({ tasks: ALL_AUTO });
  assert.equal((await run(d, 'r1').done).code, 0);
  addFeatures(d, [['002-next', 'T020', '001']]);
  const second = run(d, 'r2'); assert.equal((await second.done).code, 0);
  assert.equal(feature(d, '001-demo').status, 'IN-BATCH');
  assert.equal(feature(d, '002-next').status, 'IN-BATCH');
  assert.equal(summarize(ledgerOf(d)).run.batch, 'ccs/batch-r1');
  assert.ok(inBranch(d, 'ccs/batch-r1', 'src/T020.txt'));
  assert.ok(!callsOf(second.logs.claude).some(c => c.cwd.endsWith('001-demo')), 'nothing paid for the feature already in the batch');

  g(d, 'merge', '--squash', '-q', 'ccs/batch-r1'); g(d, 'commit', '-q', '-m', 'batch (squashed)');
  addFeatures(d, [['003-after', 'T030', '002']]);
  const third = await run(d, 'r3').done; assert.equal(third.code, 0, third.out);
  assert.equal(summarize(ledgerOf(d)).run.batch, 'ccs/batch-r3');
  assert.equal(feature(d, '001-demo').status, 'MERGED');
  assert.equal(feature(d, '003-after').status, 'IN-BATCH');
  assert.equal(g(d, 'diff', '--name-only', 'main', 'ccs/batch-r3', '--', 'src'), 'src/T030.txt', 'only the new work');
});

test('a base branch that conflicts with the batch stops the run cleanly', async () => {
  const { d } = makeRepo({ tasks: ALL_AUTO });
  assert.equal((await run(d, 'r1').done).code, 0);
  mkdirSync(join(d, 'src'), { recursive: true }); writeFileSync(join(d, 'src/T001.txt'), 'written by a person\n');
  g(d, 'add', '-A'); g(d, 'commit', '-q', '-m', 'conflicting change');
  const r = await run(d, 'r2').done; assert.equal(r.code, 1);
  assert.match(r.out, /conflicts with the batch branch ccs\/batch-r1/);
  assert.equal(g(join(d, '.ccs/worktrees/batch'), 'status', '--porcelain'), '');
  assert.match(readFileSync(join(d, 'ccs-reports/latest.html'), 'utf8'), /conflicts with the batch/);
});

test('ccs-pr: summary changes nothing, then one PR is created and later updated', async () => {
  const { d, origin } = makeRepo({ withOrigin: true });
  addFeatures(d, [['002-bad', 'T020']]);
  assert.equal((await run(d, 'r1', { FAKE_BEHAVIOR: JSON.stringify({ T020: ['blocked'] }) }).done).code, 0);
  const sum = await pr(d, ['--summary']); assert.equal(sum.code, 0, sum.out);
  assert.match(sum.out, /Demo feature/); assert.match(sum.out, /Left for a person:\*\* T003/); assert.match(sum.out, /Not in this PR[\s\S]*002-bad/);
  assert.equal(sum.gh.length, 0); assert.equal(g(origin, 'branch', '--list', 'ccs/*'), '');

  const first = await pr(d); assert.equal(first.code, 0, first.out);
  assert.deepEqual(first.gh.map(a => a[1]), ['list', 'create']);
  assert.match(g(origin, 'branch', '--list', 'ccs/*'), /ccs\/batch-r1/);
  const again = await pr(d, [], { FAKE_GH_PRS: JSON.stringify([{ url: 'https://github.com/acme/demo/pull/42', state: 'OPEN' }]) });
  assert.deepEqual(again.gh.map(a => a[1]), ['list', 'edit']);
});

test('ccs-pr: refuses a branch that is not a batch, and says so when nothing is waiting', async () => {
  const { d, origin } = makeRepo({ withOrigin: true });
  assert.match((await pr(d)).out, /No batch is waiting/);
  assert.equal((await run(d, 'r1').done).code, 0);
  g(d, 'branch', 'sneaky', 'ccs/batch-r1');
  writeFileSync(join(d, '.ccs/batch.json'), JSON.stringify({ branch: 'sneaky', base: 'main' }));
  const r = await pr(d); assert.notEqual(r.code, 0); assert.match(r.out, /refusing to push sneaky/);
  assert.equal(g(origin, 'branch', '--list', 'sneaky'), '');
});

test('ccs-pr: does not raise a second PR for a batch that was already merged', async () => {
  const { d, origin } = makeRepo({ withOrigin: true });
  assert.equal((await run(d, 'r1').done).code, 0);
  const head = g(d, 'rev-parse', 'ccs/batch-r1');
  const r = await pr(d, [], { FAKE_GH_PRS: JSON.stringify([{ url: 'https://github.com/acme/demo/pull/42', state: 'MERGED', headRefOid: head }]) });
  assert.notEqual(r.code, 0); assert.match(r.out, /already merged/);
  assert.deepEqual(r.gh.map(a => a[1]), ['list']); assert.equal(g(origin, 'branch', '--list', 'ccs/*'), '');
});

// The gate is run by the runner itself: make `npm run test` depend on a file only a fix session writes.
function gateRepo(testJs) {
  const { d } = makeRepo({ tasks: oneTask('T001') });
  writeFileSync(join(d, 'test.js'), testJs); g(d, 'commit', '-qam', 'gate');
  return d;
}

test('gate: a red gate gets a fix session before review, then the feature joins the batch', async () => {
  const d = gateRepo("process.exit(require('fs').existsSync('src/fixed.txt') ? 0 : 1)\n");
  const { done, logs } = run(d, 'r1'); const r = await done; assert.equal(r.code, 0, r.out);
  assert.equal(feature(d, '001-demo').status, 'IN-BATCH', feature(d, '001-demo').reason);
  const calls = callsOf(logs.claude).map(c => c.prompt.split(/[ \n]/)[0]);
  assert.deepEqual(calls, ['CCS-RUN-TASK', 'CCS-RUN-FIX', 'Review'], 'no review is paid for while the gate is red');
});

test('gate: a gate that stays red stops after --review-rounds fixes, and a re-run tries again', async () => {
  const d = gateRepo('process.exit(1)\n');
  const first = run(d, 'r1'); assert.equal((await first.done).code, 0);
  assert.equal(feature(d, '001-demo').status, 'LEFT-OUT'); assert.match(feature(d, '001-demo').reason, /not run \(gate not green\).*final gate not green/);
  assert.equal(callsOf(first.logs.claude).filter(c => c.prompt.startsWith('CCS-RUN-FIX')).length, 2);
  const second = run(d, 'r2'); assert.equal((await second.done).code, 0);
  assert.ok(callsOf(second.logs.claude).some(c => c.prompt.startsWith('CCS-RUN-FIX')), 'the left-out feature is not stuck');
});

test('env: database and cloud variables reach neither sessions nor the gate, unless the project passes them', async () => {
  const d = gateRepo("process.exit(process.env.DATABASE_URL || !process.env.PASSED_DB_URL ? 1 : 0)\n");
  mkdirSync(join(d, '.claude'), { recursive: true }); writeFileSync(join(d, '.claude/ccs-run.json'), JSON.stringify({ passEnv: ['PASSED_DB_URL'] }));
  g(d, 'add', '-A'); g(d, 'commit', '-qm', 'pass list');
  const { done, logs } = run(d, 'r1', { DATABASE_URL: 'postgres://prod', AWS_SECRET_ACCESS_KEY: 'x', PASSED_DB_URL: 'postgres://local', CLAUDE_CODE_USE_BEDROCK: '' });
  const r = await done; assert.equal(r.code, 0, r.out);
  assert.equal(feature(d, '001-demo').status, 'IN-BATCH', feature(d, '001-demo').reason);
  for (const c of callsOf(logs.claude)) assert.deepEqual(c.env, ['PASSED_DB_URL'], c.prompt);
  assert.ok(ledgerOf(d).find(e => e.ev === 'env').removed.includes('DATABASE_URL'));
});

test('plugins: an enabled stack pack from the marketplace install is loaded; a disabled one is not', async () => {
  const { d } = makeRepo();
  const pack = (name) => { const p = mkdtempSync(join(tmpdir(), `${name}-`)); mkdirSync(join(p, '.claude-plugin'));
    writeFileSync(join(p, '.claude-plugin/plugin.json'), JSON.stringify({ name })); return p; };
  const on = pack('ccs-fake-on'), off = pack('ccs-fake-off');
  const list = [{ id: 'ccs-fake-on@m', enabled: true, installPath: on }, { id: 'ccs-fake-off@m', enabled: false, installPath: off }];
  // no --no-auto-plugin-dirs here: this is the discovery under test
  const p = spawn('node', [RUN, '--repo', d, '--claude-bin', FAKE, '--no-install'], { env: { ...process.env, FAKE_PLUGINS: JSON.stringify(list) } });
  assert.equal(await new Promise(res => p.on('close', res)), 0);
  const loaded = ledgerOf(d).find(e => e.ev === 'plugins').loaded;
  assert.ok(loaded.includes('ccs-fake-on')); assert.ok(!loaded.includes('ccs-fake-off'));
});

test('lock: a second run is refused while one is active; a lock left by a dead process is taken over', async () => {
  const { d } = makeRepo();
  const first = run(d, 'r1', { FAKE_BEHAVIOR: JSON.stringify({ T001: ['slow'] }) });
  for (let i = 0; i < 100 && !existsSync(join(d, '.ccs/run.lock')); i++) await new Promise(r => setTimeout(r, 100));
  const second = await run(d, 'r2').done; assert.equal(second.code, 2, second.out); assert.match(second.out, /another run is active/);
  first.p.kill('SIGTERM'); await first.done;
  assert.ok(!existsSync(join(d, '.ccs/run.lock')), 'released on exit');
  writeFileSync(join(d, '.ccs/run.lock'), '999999999');
  const third = await run(d, 'r3').done; assert.equal(third.code, 0, third.out);
});

test('entry point: the runner also starts from a symlinked path with a space', async () => {
  const link = join(mkdtempSync(join(tmpdir(), 'ccs link ')), 'plugin dir');
  symlinkSync(join(here, '../plugins/ccs-core'), link);
  const out = execFileSync('node', [join(link, 'bin/ccs-run.mjs'), '--help'], { encoding: 'utf8' });
  assert.match(out, /--budget-usd/);
});
