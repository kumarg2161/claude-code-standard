// Restore dependencies from every lockfile, not only the root one: sessions are not allowed to install.
import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

const LOCKS = [['pnpm-lock.yaml', 'pnpm', ['install', '--frozen-lockfile']], ['package-lock.json', 'npm', ['ci']],
  ['yarn.lock', 'yarn', ['install', '--immutable']], ['bun.lock', 'bun', ['install', '--frozen-lockfile']], ['bun.lockb', 'bun', ['install', '--frozen-lockfile']]];
const SKIP = new Set(['node_modules', '.git', '.ccs', 'dist', 'build', 'target', '.next', 'vendor', 'fixtures', '__fixtures__', 'examples', 'templates']);

export function installPlan(root, depth = 3) {
  const out = [];
  const walk = (dir, level) => {
    const entries = readdirSync(dir, { withFileTypes: true });
    const lock = LOCKS.find(([f]) => entries.some(e => e.name === f));
    if (lock) out.push({ dir: relative(root, dir) || '.', cwd: dir, cmd: lock[1], args: lock[2] });
    if (level < depth) for (const e of entries) if (e.isDirectory() && !SKIP.has(e.name)) walk(join(dir, e.name), level + 1);
  };
  walk(root, 0);
  return out;
}
