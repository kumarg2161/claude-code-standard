// Work must not get stuck, vanish or pass untested. Shares the runner helpers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdirSync, chmodSync, rmSync, mkdtempSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { g, makeRepo, oneTask, run, runner, feature, callsOf, ledgerOf, inBranch, TASKS, PR } from './helpers.mjs';
import { parseTasks } from '../plugins/ccs-core/bin/lib/tasks.mjs';
import { installPlan } from '../plugins/ccs-core/bin/lib/install.mjs';
import { costOf, overBudget } from '../plugins/ccs-core/bin/lib/cost.mjs';
import { syncBatch } from '../plugins/ccs-core/bin/lib/sync.mjs';
import { projectSettings } from '../plugins/ccs-core/bin/ccs-contain.mjs';
import { parseVerdict } from '../plugins/ccs-core/bin/lib/review.mjs';
import { changedFiles, testSettingChanges, untested } from '../plugins/ccs-core/bin/lib/gate.mjs';
import { outageKind } from '../plugins/ccs-core/bin/lib/outage.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const solo = () => makeRepo({ tasks: oneTask('T001') }).d;
const reviews = log => callsOf(log).filter(c => c.prompt.startsWith('Review'));
const commitAll = (d, msg) => { g(d, 'add', '-A'); g(d, 'commit', '-qm', msg); };

test('a checkbox line that cannot be read is a problem, and its feature does not run', async () => {
  const bad = oneTask('T001') + '- [ ] **T002** forgotten\n      AC: AC-2.1 ok | check: npm run test\n';
  assert.match(parseTasks(bad).problems[0].msg, /unreadable task line/);
  assert.match(parseTasks(oneTask('T001').replace('deps: none', '')).problems[0].msg, /no "deps:"/);
  const { d } = makeRepo({ tasks: bad });
  const { done, logs } = run(d, 'r1'); assert.equal((await done).code, 0);
  assert.equal(feature(d, '001-demo').status, 'LEFT-OUT'); assert.match(feature(d, '001-demo').reason, /unreadable/);
  assert.equal(callsOf(logs.claude).length, 0);
});

test('a rejected bookkeeping commit leaves the feature out, and the next run completes it', async () => {
  const d = solo();
  const hook = join(d, '.git/hooks/commit-msg');
  writeFileSync(hook, '#!/bin/sh\ngrep -q "^chore(tasks)" "$1" && { echo "scope not allowed" >&2; exit 1; }\nexit 0\n'); chmodSync(hook, 0o755);
  const first = await run(d, 'r1').done; assert.equal(first.code, 0, first.out);
  assert.equal(feature(d, '001-demo').status, 'LEFT-OUT'); assert.match(feature(d, '001-demo').reason, /git commit .* failed: scope not allowed/);
  rmSync(hook);
  const second = await run(d, 'r2').done; assert.equal(second.code, 0, second.out);
  assert.equal(feature(d, '001-demo').status, 'IN-BATCH', feature(d, '001-demo').reason);
});

test('a changed component without a test command does not pass the gate', async () => {
  const d = solo();
  writeFileSync(join(d, 'package.json'), JSON.stringify({ name: 'demo', scripts: { lint: 'node test.js' } })); commitAll(d, 'lint only');
  const { done, logs } = run(d, 'r1', { FAKE_WRITE: JSON.stringify({ 'src/a.js': 'export const a = 1;\n' }) }); assert.equal((await done).code, 0);
  assert.match(feature(d, '001-demo').reason || '', /no test command for \./);
  assert.equal(reviews(logs.claude).length, 0);
});

test('a feature that rewrites the test script is left out until a person accepts it', async () => {
  const d = solo();
  const edit = { FAKE_WRITE: JSON.stringify({ 'package.json': JSON.stringify({ name: 'demo', scripts: { test: 'true' } }) }) };
  const first = run(d, 'r1', edit); assert.equal((await first.done).code, 0);
  assert.match(feature(d, '001-demo').reason || '', /changed script test in package\.json.*--accept-test-changes 001/);
  assert.equal(reviews(first.logs.claude).length, 0);
  const second = runner(d, ['--budget-usd', '20', '--run-id', 'r2', '--accept-test-changes', '001']); assert.equal((await second.done).code, 0);
  assert.equal(feature(d, '001-demo').status, 'IN-BATCH', feature(d, '001-demo').reason);
});

test('no review is paid for when a task failed', async () => {
  const { d } = makeRepo();
  const { done, logs } = run(d, 'r1', { FAKE_BEHAVIOR: JSON.stringify({ T002: ['fail', 'fail', 'fail'] }) }); assert.equal((await done).code, 0);
  assert.equal(feature(d, '001-demo').status, 'LEFT-OUT'); assert.equal(reviews(logs.claude).length, 0);
});

test('a human task ticked on the base branch after a run is combined with the ticks in the batch', async () => {
  const { d } = makeRepo();
  assert.equal((await run(d, 'r1').done).code, 0);
  const file = join(d, 'specs/001-demo/tasks.md');
  writeFileSync(file, readFileSync(file, 'utf8').replace('- [ ] T003', '- [x] T003')); commitAll(d, 'chore(tasks): T003 done by a person');
  const r = await run(d, 'r2').done; assert.equal(r.code, 0, r.out);
  assert.equal(feature(d, '001-demo').status, 'IN-BATCH', feature(d, '001-demo').reason);
  const tasks = g(d, 'show', 'ccs/batch-r1:specs/001-demo/tasks.md');
  for (const id of ['T001', 'T002', 'T003', 'T004']) assert.match(tasks, new RegExp(`- \\[x\\] ${id}`));
  assert.ok(inBranch(d, 'ccs/batch-r1', 'src/T004.txt'));
});

test('dependencies are installed for every lockfile, not only the root one', () => {
  const d = mkdtempSync(join(tmpdir(), 'ccs-inst-'));
  for (const [dir, lock] of [['backend', 'package-lock.json'], ['apps/web', 'pnpm-lock.yaml'], ['node_modules/x', 'yarn.lock']]) {
    mkdirSync(join(d, dir), { recursive: true }); writeFileSync(join(d, dir, lock), ''); }
  assert.deepEqual(installPlan(d).map(p => `${p.dir}:${p.cmd}`).sort(), ['apps/web:pnpm', 'backend:npm']);
});

test('verify.json overrides the folders it lists and keeps the others', () => {
  const d = mkdtempSync(join(tmpdir(), 'ccs-verify-')); g(d, 'init', '-q');
  for (const app of ['api', 'web']) { mkdirSync(join(d, 'apps', app), { recursive: true });
    writeFileSync(join(d, 'apps', app, 'package.json'), JSON.stringify({ scripts: { test: 'x' } })); }
  mkdirSync(join(d, '.claude')); writeFileSync(join(d, '.claude/verify.json'), JSON.stringify({ components: [{ dir: 'apps/api', test: 'custom' }] }));
  const out = execFileSync('bash', [join(root, 'plugins/ccs-core/scripts/detect-verify.sh')], { cwd: d, encoding: 'utf8' });
  assert.match(out, /apps\/api\tcustom\ttest\tcustom/); assert.match(out, /apps\/web\tnode\ttest/); assert.doesNotMatch(out, /apps\/api\tnode/);
});

test('an outage is waited out and costs no attempt; a lasting one stops the run without failing the task', async () => {
  const d = solo();
  const short = runner(d, ['--budget-usd', '20', '--run-id', 'r1', '--outage-waits', '0,0'], { FAKE_BEHAVIOR: JSON.stringify({ T001: ['outage', 'outage', 'pass'] }) });
  assert.equal((await short.done).code, 0);
  assert.equal(feature(d, '001-demo').status, 'IN-BATCH', feature(d, '001-demo').reason);
  assert.equal(feature(d, '001-demo').tasks[0].attempts.length, 1);

  const e = solo();
  const long = runner(e, ['--budget-usd', '20', '--run-id', 'r1', '--outage-waits', '0'], { FAKE_BEHAVIOR: JSON.stringify({ T001: ['outage'] }) });
  assert.equal((await long.done).code, 0);
  assert.equal(ledgerOf(e).find(x => x.ev === 'stop').reason, 'outage');
  assert.equal(feature(e, '001-demo').tasks[0].status, 'NOT-STARTED');
});

test('fix-session notes reach the ledger, the report and the next reviewer', async () => {
  const d = solo();
  const { done, logs } = run(d, 'r1', { FAKE_REVIEW: JSON.stringify(['changes', 'approved']), FAKE_NOTES: '- WONTFIX F-1: guarded at src/x.ts:4\n- NEEDS-HUMAN F-2: which limit applies?\n' });
  assert.equal((await done).code, 0);
  assert.deepEqual(feature(d, '001-demo').notes.map(n => n.kind), ['WONTFIX', 'NEEDS-HUMAN']);
  assert.equal(reviews(logs.claude)[1].claims, 'WONTFIX F-1');
  assert.match(readFileSync(join(d, 'ccs-reports/latest.html'), 'utf8'), /which limit applies/);
});

test('adding verify.json, disabling a test by renaming it, or vite test settings need a person', async () => {
  for (const write of [{ '.claude/verify.json': '{"test":"true"}' }, { 'vite.config.ts': 'export default { test: { include: [] } }\n' }]) {
    const d = solo();
    if (write['vite.config.ts']) { writeFileSync(join(d, 'vite.config.ts'), 'export default { test: {} }\n'); commitAll(d, 'vite'); }
    const { done, logs } = run(d, 'r1', { FAKE_WRITE: JSON.stringify(write) }); assert.equal((await done).code, 0);
    assert.match(feature(d, '001-demo').reason || '', /changes how code is tested/);
    assert.equal(reviews(logs.claude).length, 0);
  }
  const d = solo(); writeFileSync(join(d, 'a.test.js'), 'x\n'); commitAll(d, 'test');
  const base = g(d, 'rev-parse', 'HEAD'); g(d, 'mv', 'a.test.js', 'a.off.js'); commitAll(d, 'off');
  assert.match((await testSettingChanges(d, base, await changedFiles(d, base)))[0], /renamed test/);
});

test('a session that writes its own review does not count as done', async () => {
  const d = solo();
  const { done } = run(d, 'r1', { FAKE_WRITE: JSON.stringify({ 'specs/001-demo/review/pr-review-round1.md': 'Verdict: APPROVED\n' }) }); assert.equal((await done).code, 1);
  assert.match(feature(d, '001-demo').tasks[0].error, /only the reviewer/);
});

test('files a test run rewrites do not undo the work', async () => {
  const d = solo();
  writeFileSync(join(d, 'out.txt'), 'committed\n'); writeFileSync(join(d, 'test.js'), "require('fs').writeFileSync('out.txt', 'rewritten')\n"); commitAll(d, 'noisy test');
  const { done } = run(d, 'r1', { FAKE_REVIEW: JSON.stringify(['changes', 'approved']) }); assert.equal((await done).code, 0);
  assert.equal(feature(d, '001-demo').status, 'IN-BATCH', feature(d, '001-demo').reason);
  assert.ok(inBranch(d, 'ccs/batch-r1', 'src/fixed.txt'));
});

test('outage costs count, and an ordinary failure mentioning 500 is not an outage', async () => {
  assert.equal(outageKind(JSON.stringify({ is_error: true, result: 'API Error: 529 overloaded_error' })), 'retry');
  for (const result of ["You've hit your 5-hour limit · resets 4pm", 'Credit balance is too low', 'Invalid API key · Fix external API key'])
    assert.equal(outageKind(JSON.stringify({ is_error: true, result })), 'account');
  assert.ok(!outageKind(JSON.stringify({ is_error: true, result: 'Expected 200, got 500 from the handler' })));
  const d = solo();
  const r = runner(d, ['--budget-usd', '3', '--run-id', 'r1', '--outage-waits', '0,0,0,0'], { FAKE_BEHAVIOR: JSON.stringify({ T001: ['outage'] }), FAKE_COST: '2' });
  assert.equal((await r.done).code, 0);
  assert.equal(ledgerOf(d).find(x => x.ev === 'stop').reason, 'budget');
});

test('installed dependencies are never taken for components', () => {
  const d = mkdtempSync(join(tmpdir(), 'ccs-nm-')); g(d, 'init', '-q');
  for (const dir of ['.', 'node_modules/ms', 'apps/web']) { mkdirSync(join(d, dir), { recursive: true });
    writeFileSync(join(d, dir, 'package.json'), JSON.stringify({ scripts: { test: 'x' } })); }
  const out = execFileSync('bash', [join(root, 'plugins/ccs-core/scripts/detect-verify.sh')], { cwd: d, encoding: 'utf8' });
  assert.doesNotMatch(out, /node_modules/); assert.match(out, /^\.\tnode\ttest/m); assert.match(out, /^apps\/web\tnode\ttest/m);
});

test('an account limit stops the run at once and fails no task', async () => {
  const d = solo();
  const { done, logs } = run(d, 'r1', { FAKE_BEHAVIOR: JSON.stringify({ T001: ['limit'] }) }); assert.equal((await done).code, 1); // nothing was done: a schedule must notice
  assert.equal(ledgerOf(d).find(x => x.ev === 'stop').reason, 'account');
  assert.equal(callsOf(logs.claude).length, 1);
  assert.equal(feature(d, '001-demo').tasks[0].status, 'NOT-STARTED');
});

test('adding a runner config where tests already ran needs a person', async () => {
  const d = solo();
  const { done } = run(d, 'r1', { FAKE_WRITE: JSON.stringify({ 'vitest.config.ts': 'export default { test: { passWithNoTests: true } }\n' }) }); assert.equal((await done).code, 0);
  assert.match(feature(d, '001-demo').reason || '', /added test settings vitest\.config\.ts/);
});

test('numbered and checkbox-less task lines are not dropped silently', () => {
  for (const line of ['1. [ ] T002 numbered', '- T002 no box']) assert.equal(parseTasks(oneTask('T001') + line + '\n').problems.length, 1, line);
});

const medium = (seq, env = {}, extra = []) => {
  const d = solo();
  const r = runner(d, ['--budget-usd', '20', '--run-id', 'r1', ...extra], { FAKE_REVIEW: JSON.stringify(seq), ...env });
  return { d, ...r };
};
const fixes = log => callsOf(log).filter(c => c.prompt.startsWith('CCS-RUN-FIX'));

test('a MEDIUM finding gets one fix round, kept when checks and re-review pass', async () => {
  const { d, done, logs } = medium(['medium', 'medium']); assert.equal((await done).code, 0);
  assert.equal(feature(d, '001-demo').status, 'IN-BATCH', feature(d, '001-demo').reason);
  assert.equal(fixes(logs.claude).length, 1); assert.equal(reviews(logs.claude).length, 2);
  assert.ok(reviews(logs.claude)[0].checks, 'the reviewer is told what the runner ran');
  assert.ok(inBranch(d, 'ccs/batch-r1', 'src/fixed.txt'));
  assert.equal(feature(d, '001-demo').mediumFix.kept, true);
  const html = readFileSync(join(d, 'ccs-reports/latest.html'), 'utf8');
  assert.match(html, /Open review findings/); assert.match(html, /bad id answers 500/);
  const body = execFileSync('node', [PR, '--repo', d, '--summary'], { encoding: 'utf8' });
  assert.match(body, /Open review findings:\*\*\n- F-1 MEDIUM `src\/app\.js:8`/);
  assert.doesNotMatch(body, /@someone/);
});

test('a fix that breaks the checks, or is not approved again, is thrown away', async () => {
  for (const [seq, env, why] of [[['medium'], { FAKE_FIX_BREAKS: '1' }, /broke the checks/], [['medium', 'changes'], {}, /re-review said CHANGES-REQUIRED/]]) {
    const { d, done } = medium(seq, env); assert.equal((await done).code, 0);
    const f = feature(d, '001-demo');
    assert.equal(f.status, 'IN-BATCH', f.reason);
    assert.match(f.mediumFix.reason, why); assert.deepEqual(f.findings.map(x => x.severity), ['MEDIUM']);
    assert.ok(!inBranch(d, 'ccs/batch-r1', 'src/fixed.txt'));
    assert.match(execFileSync('node', [PR, '--repo', d, '--summary'], { encoding: 'utf8' }), /F-1 MEDIUM/);
  }
});

test('--review-rounds 0 turns the MEDIUM round off', async () => {
  const { d, done, logs } = medium(['medium'], {}, ['--review-rounds', '0']); assert.equal((await done).code, 0);
  assert.equal(feature(d, '001-demo').status, 'IN-BATCH'); assert.equal(fixes(logs.claude).length, 0);
});

const pkg = test => JSON.stringify({ scripts: test ? { test } : {} });
const monorepo = () => {
  const d = mkdtempSync(join(tmpdir(), 'ccs-mono-'));
  for (const [dir, t] of [['.', 'pnpm -r test'], ['apps/api', 'vitest run'], ['apps/mobile', null]]) {
    mkdirSync(join(d, dir, 'src'), { recursive: true }); writeFileSync(join(d, dir, 'package.json'), pkg(t)); }
  return d;
};
const rows = [{ dir: '.', kind: 'test' }, { dir: 'apps/api', kind: 'test' }];

test('a root test script does not cover a package that has its own manifest and no tests', () => {
  const d = monorepo();
  assert.deepEqual(untested(d, [['M', 'apps/mobile/src/Pay.tsx'], ['M', 'apps/api/src/a.ts'], ['M', 'src/root.ts']], rows), ['apps/mobile']);
  writeFileSync(join(d, 'apps/mobile/package.json'), pkg('true'));
  assert.deepEqual(untested(d, [['A', 'apps/mobile/package.json'], ['A', 'apps/mobile/src/Pay.tsx']], [...rows, { dir: 'apps/mobile', kind: 'test' }]), ['apps/mobile']);
  mkdirSync(join(d, '.claude')); writeFileSync(join(d, '.claude/verify.json'), '{"test":"make test"}');
  assert.deepEqual(untested(d, [['M', 'apps/mobile/src/Pay.tsx']], [{ dir: '.', kind: 'test' }]), []);
});

test('focused and skipped tests added by a branch need a person', async () => {
  const d = solo(); writeFileSync(join(d, 'a.test.js'), "it('a', f);\nit.skipIf(ci)('b', f);\n"); commitAll(d, 'test');
  const base = g(d, 'rev-parse', 'HEAD');
  writeFileSync(join(d, 'a.test.js'), "it('a', f);\nit.skipIf(ci)('b', f);\nit('c', f);\n"); commitAll(d, 'more');
  assert.deepEqual(await testSettingChanges(d, base, await changedFiles(d, base)), []);
  writeFileSync(join(d, 'b.test.js'), "describe.only('x', f);\n"); commitAll(d, 'focus');
  assert.match((await testSettingChanges(d, base, await changedFiles(d, base)))[0], /\.only\/\.skip\) added in b\.test\.js/);
});

test('a bold severity counts, and an unreadable one is never approved', () => {
  const row = s => `| ID | Severity | L | I | F |\n| F-1 | ${s} | a:1 | bad | fix |\n\nVerdict: APPROVED\n`;
  assert.equal(parseVerdict(row('**HIGH**')).verdict, 'CHANGES-REQUIRED');
  assert.equal(parseVerdict(row('**HIGH**')).counts.HIGH, 1);
  assert.equal(parseVerdict(row('Severe')).verdict, 'CHANGES-REQUIRED');
  assert.equal(parseVerdict(row('LOW')).verdict, 'APPROVED');
});

test('the review runs on the model its agent file names unless one is given', async () => {
  const model = argv => argv[argv.indexOf('--model') + 1];
  const a = run(solo(), 'r1'); assert.equal((await a.done).code, 0);
  assert.equal(model(reviews(a.logs.claude)[0].argv), 'opus');
  const b = runner(solo(), ['--budget-usd', '20', '--run-id', 'r1', '--review-model', 'haiku']); assert.equal((await b.done).code, 0);
  assert.equal(model(reviews(b.logs.claude)[0].argv), 'haiku');
});

test('a PR that changes database code says it met no real database', async () => {
  const d = solo();
  assert.equal((await run(d, 'r1', { FAKE_WRITE: JSON.stringify({ 'src/user.repository.js': 'export const a = 1;\n' }) }).done).code, 0);
  assert.match(execFileSync('node', [PR, '--repo', d, '--summary'], { encoding: 'utf8' }), /not run against a real database[\s\S]*user\.repository\.js/);
});

test('a review that asked for changes and was never fixed gets its fix on the next run', async () => {
  const d = solo();
  const first = runner(d, ['--budget-usd', '20', '--run-id', 'r1', '--review-rounds', '0'], { FAKE_REVIEW: '["changes"]' });
  assert.equal((await first.done).code, 0); assert.equal(feature(d, '001-demo').status, 'LEFT-OUT');
  const second = run(d, 'r2'); assert.equal((await second.done).code, 0);
  assert.equal(feature(d, '001-demo').status, 'IN-BATCH', feature(d, '001-demo').reason);
  assert.equal(fixes(second.logs.claude).length, 1); assert.equal(reviews(second.logs.claude).length, 1);
  assert.ok(inBranch(d, 'ccs/batch-r1', 'specs/001-demo/review/pr-review-round2.md'));
});

test('a failed attempt keeps its code, and a run where nothing worked ends as failed', async () => {
  const d = solo();
  const r = await run(d, 'r1', { FAKE_BEHAVIOR: JSON.stringify({ T001: ['fail'] }), FAKE_WRITE: '{}' }).done;
  assert.equal(r.code, 1, r.out);
  assert.equal(ledgerOf(d).find(x => x.ev === 'run_end').status, 'failed');
  assert.match(readFileSync(join(d, '.ccs/runs/r1/logs/001-demo/T001.attempt3.patch'), 'utf8'), /plan T001/);
});

test('an error status from the CLI decides what kind of problem it was', () => {
  const kind = (result, api_error_status) => outageKind(JSON.stringify({ is_error: true, result, api_error_status }));
  assert.equal(kind('Failed to authenticate. API Error: 401 OAuth access token is invalid.'), 'account');
  assert.equal(kind('Request rejected', 403), 'account');
  assert.equal(kind('Something went wrong', 529), 'retry');
  assert.equal(kind('the handler answers 500', null), null);
});

test('a session that reports no cost is charged its budget, and one that hit its cap is not retried', () => {
  assert.equal(costOf({ stdout: '' }, 5), 5);
  assert.equal(costOf({ stdout: '{"total_cost_usd":0}' }, 5), 0);
  assert.equal(costOf({ spawnError: true, stdout: '' }, 5), 0);
  assert.equal(overBudget('{"subtype":"error_max_budget_usd"}'), true);
  assert.equal(overBudget('{"subtype":"success"}'), false);
});

const drop = (d, ...a) => spawnSync('node', [join(root, 'plugins/ccs-core/bin/ccs-drop.mjs'), ...a, '--repo', d], { encoding: 'utf8' });
const twoFeatures = () => {
  const { d } = makeRepo({ tasks: oneTask('T001') });
  mkdirSync(join(d, 'specs/002-next'), { recursive: true });
  writeFileSync(join(d, 'specs/002-next/spec.md'), '# Feature Spec: Next\n\n- **Status:** APPROVED\n- **FR-001:** MUST\n');
  writeFileSync(join(d, 'specs/002-next/plan.md'), '# Plan\n');
  writeFileSync(join(d, 'specs/002-next/tasks.md'), oneTask('T009'));
  commitAll(d, 'second');
  return d;
};

test('dropping one feature takes only its work out of the batch, and keeps a copy', async () => {
  const d = twoFeatures();
  assert.equal((await run(d, 'r1').done).code, 0);
  assert.ok(inBranch(d, 'ccs/batch-r1', 'src/T001.txt') && inBranch(d, 'ccs/batch-r1', 'src/T009.txt'));
  const r = drop(d, '002'); assert.equal(r.status, 0, r.stderr);
  assert.ok(inBranch(d, 'ccs/batch-r1', 'src/T001.txt')); assert.ok(!inBranch(d, 'ccs/batch-r1', 'src/T009.txt'));
  assert.match(readFileSync(join(d, 'specs/002-next/spec.md'), 'utf8'), /Status:\*\* DROPPED/);
  assert.match(g(d, 'for-each-ref', 'refs/ccs-backup'), /002-next-/);
  assert.equal((await run(d, 'r2').done).code, 0);
  assert.ok(!inBranch(d, 'ccs/batch-r1', 'src/T009.txt'));
});

test('clearing the only feature removes the batch, and the next run builds and reviews it afresh', async () => {
  const d = solo();
  assert.equal((await run(d, 'r1').done).code, 0);
  const r = drop(d, '001', '--redo'); assert.equal(r.status, 0, r.stderr);
  assert.equal(g(d, 'branch', '--list', 'ccs/*'), '');
  const again = run(d, 'r2'); assert.equal((await again.done).code, 0);
  assert.equal(reviews(again.logs.claude).length, 1);
  assert.equal(feature(d, '001-demo').status, 'IN-BATCH', feature(d, '001-demo').reason);
});

test('a rejected batch started again does not reuse its old approval', async () => {
  const d = solo();
  assert.equal((await run(d, 'r1').done).code, 0);
  const again = runner(d, ['--budget-usd', '20', '--run-id', 'r2', '--new-batch']); assert.equal((await again.done).code, 0);
  assert.equal(reviews(again.logs.claude).length, 1);
});

test('commits a colleague pushed to the batch are taken in, not lost or in the way', async () => {
  const { d, origin } = makeRepo({ tasks: oneTask('T001'), withOrigin: true });
  assert.equal((await run(d, 'r1').done).code, 0);
  g(d, 'push', '-q', 'origin', 'ccs/batch-r1');
  const other = mkdtempSync(join(tmpdir(), 'ccs-other-'));
  g(other, 'clone', '-q', origin, '.'); g(other, 'config', 'user.email', 'o@o'); g(other, 'config', 'user.name', 'o');
  g(other, 'checkout', '-q', 'ccs/batch-r1'); writeFileSync(join(other, 'colleague.md'), 'x\n'); commitAll(other, 'review fix'); g(other, 'push', '-q');
  const s = await syncBatch(d);
  assert.equal(s.ok, true, s.message); assert.ok(inBranch(d, 'ccs/batch-r1', 'colleague.md'));
  writeFileSync(join(other, 'colleague.md'), 'theirs\n'); commitAll(other, 'more'); g(other, 'push', '-q');
  const mine = join(d, '.ccs/worktrees/batch'); // the run left the batch checked out here
  writeFileSync(join(mine, 'colleague.md'), 'mine\n'); commitAll(mine, 'mine');
  assert.match((await syncBatch(d)).message, /conflicts/);
  assert.equal(g(mine, 'status', '--porcelain'), '');
});

test('project settings: prepare runs before the gate, and only safe values reach docker', async () => {
  const d = solo(); mkdirSync(join(d, '.claude'), { recursive: true });
  writeFileSync(join(d, '.claude/ccs-run.json'), JSON.stringify({ prepare: 'echo ready > prepared.txt', egress: ['binaries.prisma.sh'], container: { node: '24' } }));
  writeFileSync(join(d, '.gitignore'), 'prepared.txt\n');
  writeFileSync(join(d, 'test.js'), "require('fs').readFileSync('prepared.txt')\n"); commitAll(d, 'settings');
  assert.deepEqual(projectSettings(d), { node: '24', dockerfile: null, egress: ['binaries.prisma.sh'], passEnv: [] });
  assert.equal((await run(d, 'r1').done).code, 0);
  assert.equal(feature(d, '001-demo').status, 'IN-BATCH', feature(d, '001-demo').reason);
});

test('findings are not called open once code changed after the review', async () => {
  const { d, done } = medium(['medium'], {}, ['--review-rounds', '0']); assert.equal((await done).code, 0);
  const summary = () => execFileSync('node', [PR, '--repo', d, '--summary'], { encoding: 'utf8' });
  assert.match(summary(), /Open review findings:/);
  const wt = join(d, '.ccs/worktrees/batch'); writeFileSync(join(wt, 'src/later.js'), 'x\n'); commitAll(wt, 'fix: feedback');
  assert.match(summary(), /code changed after it/); assert.doesNotMatch(summary(), /Open review findings:/);
});

test('drop refuses a feature others depend on, an unclear number, and keeps commits that are not its own', async () => {
  const d = twoFeatures();
  const spec = join(d, 'specs/002-next/spec.md');
  writeFileSync(spec, `${readFileSync(spec, 'utf8')}- **Depends on:** 001\n`); commitAll(d, 'depends');
  assert.equal((await run(d, 'r1').done).code, 0);
  const blocked = drop(d, '001'); assert.notEqual(blocked.status, 0); assert.match(blocked.stderr, /002-next depend/);
  assert.ok(inBranch(d, 'ccs/batch-r1', 'src/T001.txt'));
  const wt = join(d, '.ccs/worktrees/batch'); writeFileSync(join(wt, 'colleague.md'), 'x\n'); commitAll(wt, 'colleague');
  const r = drop(d, '002-next'); assert.equal(r.status, 0, r.stderr);
  assert.match(execFileSync('node', [PR, '--repo', d, '--summary'], { encoding: 'utf8' }), /removed from this batch[\s\S]*not re-tested/);
  const last = drop(d, '001'); assert.equal(last.status, 0, last.stderr);
  assert.ok(inBranch(d, 'ccs/batch-r1', 'colleague.md')); assert.ok(!inBranch(d, 'ccs/batch-r1', 'src/T001.txt'));
  mkdirSync(join(d, 'specs/001-zeta')); writeFileSync(join(d, 'specs/001-zeta/spec.md'), '# Feature Spec: Z\n- **Status:** DRAFT\n'); commitAll(d, 'twin');
  assert.match(drop(d, '001').stderr, /give the full folder name/);
});

test('a prepare step broken by a MEDIUM fix restores the approved version', async () => {
  const d = solo(); mkdirSync(join(d, '.claude'), { recursive: true });
  writeFileSync(join(d, '.claude/ccs-run.json'), JSON.stringify({ prepare: 'test ! -f src/fixed.txt' })); commitAll(d, 'prepare');
  const r = runner(d, ['--budget-usd', '20', '--run-id', 'r1'], { FAKE_REVIEW: '["medium"]' }); assert.equal((await r.done).code, 0);
  const f = feature(d, '001-demo');
  assert.equal(f.status, 'IN-BATCH', f.reason); assert.match(f.mediumFix.reason, /broke the checks/);
  assert.ok(!inBranch(d, 'ccs/batch-r1', 'src/fixed.txt'));
});

test('a run where nothing could be done exits non-zero', async () => {
  const d = solo(); mkdirSync(join(d, '.claude'), { recursive: true });
  writeFileSync(join(d, '.claude/ccs-run.json'), JSON.stringify({ prepare: 'false' })); commitAll(d, 'bad prepare');
  assert.equal((await run(d, 'r1').done).code, 1);
  assert.equal((await run(solo(), 'r1', { FAKE_BEHAVIOR: '{"T001":["limit"]}' }).done).code, 1);
});

test('ordinary code is not taken for a focused test', async () => {
  const d = solo(); const base = g(d, 'rev-parse', 'HEAD');
  mkdirSync(join(d, 'tests')); writeFileSync(join(d, 'tests/test_model.py'), 'model.fit(X, y)\n'); commitAll(d, 'py');
  assert.deepEqual(await testSettingChanges(d, base, await changedFiles(d, base)), []);
});

test('a project Dockerfile must live where a change to it is held for a person', () => {
  const d = solo(); mkdirSync(join(d, '.claude'), { recursive: true }); mkdirSync(join(d, 'docker'));
  writeFileSync(join(d, 'docker/Dockerfile'), 'FROM x\n');
  writeFileSync(join(d, '.claude/ccs-run.json'), JSON.stringify({ container: { dockerfile: 'docker/Dockerfile' } }));
  const r = spawnSync('node', ['-e', `import('${join(root, 'plugins/ccs-core/bin/ccs-contain.mjs')}').then(m => m.projectSettings(process.argv[1]))`, d], { encoding: 'utf8' });
  assert.match(r.stderr, /under \.claude/);
});
