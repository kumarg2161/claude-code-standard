// What the runner's own gate must not take on trust: that each changed component has a test command, and that the
// feature did not quietly change how it is tested.
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { git, showFile } from './git.mjs';

const CODE = /\.([cm]?[jt]sx?|vue|svelte|py|go|rs|java|kt|swift|rb|php|cs)$/;
const MANIFESTS = ['package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod'];
const TEST_FILE = /(^|\/)(__tests__|tests?|e2e)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(go|py)$|(^|\/)test_[^/]*\.py$/;
const TEST_CONFIG = /(^|\/)((vitest|jest|playwright)\.(config|workspace|setup)[.\w]*|pytest\.ini)$|(^|\/)\.claude\/verify\.json$/;
const SCRIPT = /^(pre|post)?(test|lint|typecheck|type-check)(:|$)/;

// [status, path] for everything the branch changed. Renames are reported as such, so a moved test is not "deleted".
export async function changedFiles(wt, base) {
  const r = await git(wt, ['diff', '--name-status', '-M', '-z', `${base}...HEAD`]);
  const parts = r.stdout.split('\0').filter(Boolean), out = [];
  for (let i = 0; i < parts.length;) {
    const status = parts[i++][0];
    if (status === 'R' || status === 'C') i++; // old name
    out.push([status, parts[i++]]);
  }
  return out;
}

// Components with changed code that no test command covers. A command in a parent folder covers its children.
export function untested(wt, changes, rows) {
  const tested = rows.filter(r => r.kind === 'test' || r.kind === 'suite').map(r => r.dir);
  const owner = file => { let d = dirname(file); while (d !== '.' && !MANIFESTS.some(m => existsSync(join(wt, d, m)))) d = dirname(d); return d; };
  const comps = new Set(changes.filter(([s, f]) => s !== 'D' && CODE.test(f) && !/^(specs|docs|\.specify)\//.test(f)).map(([, f]) => owner(f)));
  return [...comps].filter(c => !tested.some(t => t === '.' || c === t || c.startsWith(`${t}/`)));
}

// Changes to how existing code is tested: deleted tests, edited runner config, edited or removed test scripts.
export async function testSettingChanges(wt, base, changes) {
  const out = [];
  const from = (await git(wt, ['merge-base', base, 'HEAD'])).stdout.trim();
  const json = async ref => { try { return JSON.parse(await showFile(wt, ref.ref, ref.path) || 'null'); } catch { return null; } };
  for (const [status, path] of changes) {
    if (status === 'A') continue;
    if (status === 'D' && TEST_FILE.test(path)) out.push(`deleted test ${path}`);
    else if (TEST_CONFIG.test(path)) out.push(`changed ${path}`);
    else if (status === 'M' && /(^|\/)package\.json$/.test(path)) {
      const a = await json({ ref: from, path }), b = await json({ ref: 'HEAD', path });
      const names = Object.keys(a?.scripts || {}).filter(n => SCRIPT.test(n) && a.scripts[n] !== b?.scripts?.[n]);
      if (names.length) out.push(`changed script ${names.join(', ')} in ${path}`);
      if (a?.jest && JSON.stringify(a.jest) !== JSON.stringify(b?.jest)) out.push(`changed jest settings in ${path}`);
    }
  }
  return out;
}
