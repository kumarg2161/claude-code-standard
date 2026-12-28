// Inside the container: make a private clone from the bundle, run ccs-run in it, and hand back branches and records.
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, existsSync, mkdirSync, copyFileSync, cpSync, renameSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const WORK = process.env.CCS_WORK || '/work'; // set only by tests
const IN = join(WORK, 'in'), OUT = join(WORK, 'out'), REPO = join(WORK, 'repo');
const job = JSON.parse(readFileSync(join(IN, 'job.json'), 'utf8'));
const git = (...a) => execFileSync('git', a, { cwd: REPO, encoding: 'utf8' }).trim();

mkdirSync(process.env.HOME, { recursive: true });
execFileSync('git', ['init', '-q', REPO]);
git('symbolic-ref', 'HEAD', 'refs/heads/_empty'); // git will not fetch into the checked-out branch
git('config', 'user.name', job.user.name); git('config', 'user.email', job.user.email);
git('fetch', '-q', join(IN, 'repo.bundle'), 'refs/heads/*:refs/heads/*');
git('checkout', '-q', '-f', job.base);
for (const [from, to] of [['batch.json', '.ccs/batch.json'], ['ccs-run.json', '.claude/ccs-run.json'], ['verify.json', '.claude/verify.json']])
  if (existsSync(join(IN, from))) { mkdirSync(dirname(join(REPO, to)), { recursive: true }); copyFileSync(join(IN, from), join(REPO, to)); }

const runner = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'ccs-run.mjs');
const child = spawn('node', [runner, '--repo', REPO, '--base', job.base, '--run-id', job.runId, '--no-auto-plugin-dirs', ...job.args], { cwd: REPO, stdio: 'inherit' });
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => child.kill(s));
// Everything lives only in this container until it is copied out, so copy as the run goes: a killed container, or a
// host crash, then loses minutes of work and not the night.
let saved = '';
function checkpoint(final = false) {
  try {
    const refs = git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/ccs');
    if (refs && (refs !== saved || final)) {
      git('bundle', 'create', join(OUT, 'repo.bundle.tmp'), ...refs.split('\n').map(l => l.split(' ')[0]));
      renameSync(join(OUT, 'repo.bundle.tmp'), join(OUT, 'repo.bundle'));
      saved = refs;
    }
    for (const [from, to] of [['.ccs/batch.json', 'batch.json'], [`.ccs/runs/${job.runId}`, 'run']])
      if (existsSync(join(REPO, from))) cpSync(join(REPO, from), join(OUT, to), { recursive: true });
    if (final) writeFileSync(join(OUT, 'complete'), '');
  } catch (e) { console.error(`could not save progress: ${e.message}`); }
}
const timer = setInterval(checkpoint, Number(process.env.CCS_CHECKPOINT_MS) || 30000);
child.on('close', code => { clearInterval(timer); checkpoint(true); process.exit(code ?? 1); });
