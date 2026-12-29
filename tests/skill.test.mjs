import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const skill = join(root, 'plugins/ccs-core/skills/ccs');
const files = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]);
const steps = readdirSync(join(skill, 'steps'));

test('every step file named by the router or a step exists, and every step is reachable', () => {
  const named = new Set();
  for (const f of [join(skill, 'SKILL.md'), ...steps.map(s => join(skill, 'steps', s))])
    for (const [, n] of readFileSync(f, 'utf8').matchAll(/(?:`|steps\/)([a-z-]+\.md)\b/g))
      if (!/^(spec|plan|tasks|analysis|research|data-model|quickstart)\.md$/.test(n) || f.endsWith('SKILL.md')) named.add(n);
  const artifacts = new Set(['spec.md', 'analysis.md']);
  for (const n of named) if (!artifacts.has(n)) assert.ok(existsSync(join(skill, 'steps', n)), `missing steps/${n}`);
  const headless = ['run-task.md', 'run-fix.md']; // loaded by ccs-run.mjs, not by the router
  for (const s of steps) assert.ok(named.has(s) || headless.includes(s), `steps/${s} is never referenced`);
});

test('no removed command is still referred to', () => {
  const gone = ['init', 'constitution', 'specify', 'clarify', 'plan', 'tasks', 'analyze', 'approve', 'task-plan', 'testplan', 'implement', 'review',
    'verify', 'work', 'work-abandon', 'run-task', 'run-fix', 'start-task', 'review-code', 'review-security', 'design-api', 'design-database',
    'estimate-effort', 'project-status', 'write-adr'];
  const re = new RegExp(`/(ccs-core:)?ccs-(${gone.join('|')})(?![a-z-])`);
  const scan = [...files(join(root, 'plugins')), ...files(join(root, 'docs')), join(root, 'README.md')];
  for (const f of scan) assert.doesNotMatch(readFileSync(f, 'utf8'), re, relative(root, f));
});
