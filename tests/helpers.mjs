// Shared by the runner tests: a throwaway repo, the runner with a fake claude, and readers for what it left.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync, readdirSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readLedger } from '../plugins/ccs-core/bin/lib/ledger.mjs';
import { summarize } from '../plugins/ccs-core/bin/lib/summarize.mjs';

export const here = dirname(fileURLToPath(import.meta.url));
export const RUN = join(here, '../plugins/ccs-core/bin/ccs-run.mjs');
export const PR = join(here, '../plugins/ccs-core/bin/ccs-pr.mjs');
export const FAKE = join(here, 'fixtures/fake-claude.mjs');
export const GHDIR = mkdtempSync(join(tmpdir(), 'fakegh-')); 
writeFileSync(join(GHDIR, 'gh'), `#!/bin/sh\nexec node ${join(here, 'fixtures/fake-gh.mjs')} "$@"\n`); chmodSync(join(GHDIR, 'gh'), 0o755);

export const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
export const TASKS = `# Tasks: Demo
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

export function makeRepo({ tasks = TASKS, status = 'APPROVED', withOrigin = false } = {}) {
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

export function runner(repo, extra = [], env = {}) {
  const logs = { claude: join(repo, '..', `claude-${Date.now()}.log`), gh: join(repo, '..', `gh-${Date.now()}.log`) };
  const p = spawn('node', [RUN, '--repo', repo, '--claude-bin', FAKE, '--no-install', '--no-auto-plugin-dirs', '--allow-host', ...extra], {
    cwd: repo, env: { ...process.env, PATH: `${GHDIR}:${process.env.PATH}`, CCS_PASS_ENV: 'FAKE_*', FAKE_LOG: logs.claude, FAKE_GH_LOG: logs.gh, ...env } });
  let out = ''; p.stdout.on('data', x => out += x); p.stderr.on('data', x => out += x);
  const done = new Promise(r => p.on('close', code => r({ code, out })));
  return { p, done, logs };
}
export const ledgerOf = repo => { const runs = join(repo, '.ccs/runs'); const id = readdirSync(runs).sort().pop(); return readLedger(join(runs, id, 'ledger.jsonl')); };
export const statusOf = (s, id) => s.features[0].tasks.find(t => t.id === id);

export const callsOf = file => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse) : []);
export const ALL_AUTO = TASKS.replace('autonomy: human (reason: visual design)', 'autonomy: auto');
export const oneTask = id => `# Tasks\n## Phase 1: Setup\n- [ ] ${id} [setup] [shared] Work ${id}\n      AC: AC-1.1 ok | check: npm run test\n      deps: none        autonomy: auto\n`;

export const run = (d, id, env = {}) => runner(d, ['--budget-usd', '20', '--run-id', id], env);
export const feature = (d, name) => summarize(ledgerOf(d)).features.find(f => f.feature === name);
export const inBranch = (d, ref, path) => { try { g(d, 'cat-file', '-e', `${ref}:${path}`); return true; } catch { return false; } };
