// The batch branch: finished features from overnight runs, waiting for one PR. Shared by ccs-run and ccs-pr.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import * as G from './git.mjs';
import { parseTasks } from './tasks.mjs';

const stateFile = repo => join(repo, '.ccs', 'batch.json');
export function readState(repo) {
  try { return existsSync(stateFile(repo)) ? JSON.parse(readFileSync(stateFile(repo), 'utf8')) : null; } catch { return null; }
}
export function writeState(repo, state) {
  mkdirSync(join(repo, '.ccs'), { recursive: true });
  writeFileSync(stateFile(repo), JSON.stringify(state, null, 2));
}

export async function featureDirs(repo, ref) {
  return (await G.listDirs(repo, ref, 'specs')).filter(d => /^\d{3,}-/.test(d)).sort();
}
export async function tasksAt(repo, ref, feature) {
  const md = await G.showFile(repo, ref, `specs/${feature}/tasks.md`);
  return md ? parseTasks(md).tasks : [];
}
export const doneIds = tasks => tasks.filter(t => t.done).map(t => t.id);

// Features with tasks ticked on `ref` that are not ticked on `base`. Comparing checkmarks, not commits, sees through squash merges.
export async function pendingFeatures(repo, base, ref) {
  const out = [];
  for (const feature of await featureDirs(repo, ref)) {
    const inBase = new Set(doneIds(await tasksAt(repo, base, feature)));
    const tasks = await tasksAt(repo, ref, feature);
    if (tasks.some(t => t.done && !inBase.has(t.id))) out.push({ feature, tasks });
  }
  return out;
}
