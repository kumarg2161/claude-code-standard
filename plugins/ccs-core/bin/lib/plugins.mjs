// The plugins a run loads: core, any --plugin-dir, then the stack packs, from the sibling folders of a checkout or
// from the marketplace install.
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { run } from './proc.mjs';

const manifest = dir => join(dir, '.claude-plugin/plugin.json');
export const pluginName = dir => { try { return JSON.parse(readFileSync(manifest(dir), 'utf8')).name; } catch { return dir; } };

export async function findPlugins({ core, extra = [], auto = true, claudeBin = 'claude', repo }) {
  const dirs = [core, ...extra];
  if (!auto) return dirs;
  const names = new Set(dirs.map(pluginName));
  const add = d => { if (existsSync(manifest(d)) && !names.has(pluginName(d))) { names.add(pluginName(d)); dirs.push(d); } };
  for (const d of readdirSync(join(core, '..'))) if (d.startsWith('ccs-')) add(resolve(core, '..', d));
  const r = await run(claudeBin, ['plugin', 'list', '--json'], { cwd: repo, timeoutMs: 30000, graceMs: 1000 });
  let list = []; try { list = JSON.parse(r.stdout); } catch { /* older CLI: pass --plugin-dir */ }
  for (const p of Array.isArray(list) ? list : []) if (p.enabled && p.installPath && String(p.id).startsWith('ccs-')) add(p.installPath);
  return dirs;
}
