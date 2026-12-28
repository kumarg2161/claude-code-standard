// What the runner's own gate must not take on trust: that each changed component has a test command, and that the
// feature did not quietly change how it is tested.
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { git, showFile } from './git.mjs';

const CODE = /\.([cm]?[jt]sx?|vue|svelte|py|go|rs|java|kt|swift|rb|php|cs)$/;
const MANIFESTS = ['package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod'];
const TEST_FILE = /(^|\/)(__tests__|tests?|e2e)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(go|py)$|(^|\/)test_[^/]*\.py$/;
const TEST_CONFIG = /(^|\/)((vitest|jest|playwright)\.(config|workspace|setup)[.\w]*|\.mocharc[.\w]*|pytest\.ini|tox\.ini|setup\.cfg|conftest\.py)$/;
const MIXED_CONFIG = /(^|\/)(vite\.config\.[cm]?[jt]s|pyproject\.toml)$/; // holds test settings among other things
const VERIFY = /(^|\/)\.claude\/verify\.json$/;
const TOOL_CONFIG = /(^|\/)(\.[^/]+|[^/]+\.(config|rc)\.[cm]?[jt]s)$/;
const NO_OP = /^\s*(true|:|exit 0|echo\b[^&|;]*)\s*$|--passWithNoTests/;
const SCRIPT = /^(pre|post)?(test|lint|typecheck|type-check)(:|$)/;

// [status, path] for everything the branch changed. Renames are reported as such, so a moved test is not "deleted".
export async function changedFiles(wt, base) {
  const r = await git(wt, ['diff', '--name-status', '-M', '-z', `${base}...HEAD`]);
  const parts = r.stdout.split('\0').filter(Boolean), out = [];
  for (let i = 0; i < parts.length;) {
    const status = parts[i++][0];
    const from = status === 'R' || status === 'C' ? parts[i++] : null;
    out.push([status, parts[i++], from]);
  }
  return out;
}

// Components with changed code that no test command covers. A command in a parent folder covers its children.
export function untested(wt, changes, rows) {
  const tested = rows.filter(r => r.kind === 'test' || r.kind === 'suite').map(r => r.dir);
  const owner = file => { let d = dirname(file); while (d !== '.' && !MANIFESTS.some(m => existsSync(join(wt, d, m)))) d = dirname(d); return d; };
  const comps = new Set(changes.filter(([s, f]) => s !== 'D' && CODE.test(f) && !TOOL_CONFIG.test(f) && !/^(specs|docs|\.specify)\//.test(f)).map(([, f]) => owner(f)));
  return [...comps].filter(c => !tested.some(t => t === '.' || c === t || c.startsWith(`${t}/`)));
}

// Changes to how existing code is tested: deleted or disabled tests, edited runner config, edited test scripts.
export async function testSettingChanges(wt, base, changes) {
  const out = [];
  const from = (await git(wt, ['merge-base', base, 'HEAD'])).stdout.trim();
  const text = async (ref, path) => await showFile(wt, ref, path) || '';
  const json = async (ref, path) => { try { return JSON.parse(await text(ref, path) || 'null'); } catch { return null; } };
  const testsPart = (path, s) => path.endsWith('.toml') ? (s.match(/^\[tool\.pytest[\s\S]*?(?=^\[(?!tool\.pytest)|(?![\s\S]))/m) || [''])[0] : (/\btest\s*:/.test(s) ? s : '');
  // Did the component this file belongs to already have a test command when the branch started?
  const testedAt = async (ref, file) => {
    for (let d = dirname(file); ; d = dirname(d)) {
      const at = n => (d === '.' ? n : `${d}/${n}`);
      const pkg = await json(ref, at('package.json'));
      if (pkg) return !!pkg.scripts?.test;
      if (await text(ref, at('pyproject.toml'))) return true;
      if (d === '.') return false;
    }
  };
  for (const [status, path, old] of changes) {
    if (VERIFY.test(path)) { out.push(`${status === 'A' ? 'added' : 'changed'} ${path}`); continue; }
    if (status === 'A') { // normal for a new component; suspicious where tests already ran
      const mixed = MIXED_CONFIG.test(path) && testsPart(path, await text('HEAD', path));
      if ((TEST_CONFIG.test(path) && !/conftest\.py$/.test(path) || mixed) && await testedAt(from, path)) out.push(`added test settings ${path}`);
      continue;
    }
    if (status === 'D' && TEST_FILE.test(path)) out.push(`deleted test ${path}`);
    else if (status === 'R' && TEST_FILE.test(old) && !TEST_FILE.test(path)) out.push(`renamed test ${old} to ${path}`);
    else if (TEST_CONFIG.test(path)) out.push(`changed ${path}`);
    else if (MIXED_CONFIG.test(path) && testsPart(path, await text(from, old || path)) !== testsPart(path, await text('HEAD', path))) out.push(`changed test settings in ${path}`);
    else if (/(^|\/)package\.json$/.test(path)) {
      const a = await json(from, old || path), b = await json('HEAD', path);
      if (!a) continue;
      const before = a.scripts || {}, after = b?.scripts || {};
      const names = Object.keys({ ...before, ...after }).filter(n => SCRIPT.test(n) && before[n] !== after[n]
        && (n in before || /^(pre|post)/.test(n) || NO_OP.test(after[n])));
      if (names.length) out.push(`changed script ${names.join(', ')} in ${path}`);
      if (a.jest && JSON.stringify(a.jest) !== JSON.stringify(b?.jest)) out.push(`changed jest settings in ${path}`);
    }
  }
  return out;
}
