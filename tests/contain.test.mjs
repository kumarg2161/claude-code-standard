// The host side of contained runs and the egress proxy. Docker itself is not needed here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { writeFileSync, mkdirSync, mkdtempSync, existsSync, symlinkSync, readFileSync, readdirSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import tls from 'node:tls';
import { g, makeRepo, RUN, FAKE, PR, run, GHDIR, oneTask } from './helpers.mjs';
import { serverName } from '../plugins/ccs-core/container/proxy.mjs';
import { writeReport } from '../plugins/ccs-core/bin/ccs-report.mjs';
import { dockerArgs, parseArgs } from '../plugins/ccs-core/bin/ccs-contain.mjs';
import { refsUnder, importBranches, copyRecords, importState, foreignCheckouts } from '../plugins/ccs-core/bin/lib/handback.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const core = join(here, '../plugins/ccs-core');
const tmp = () => mkdtempSync(join(tmpdir(), 'ccs-contain-'));

test('the runner refuses to run directly on the host unless told to', () => {
  const { d } = makeRepo();
  const env = { ...process.env }; delete env.CCS_CONTAINER;
  assert.throws(() => execFileSync('node', [RUN, '--repo', d, '--claude-bin', FAKE], { env, stdio: 'pipe' }), e => e.status === 2 && /ccs-contain/.test(String(e.stderr)));
});

test('the container gets no host repository, home folder or secret values on its command line', () => {
  const a = dockerArgs({ name: 'n', network: 'net', image: 'img', plugins: [{ dir: '/p/core', name: 'ccs-core' }], io: '/repo/.ccs/contain/r1', env: ['ANTHROPIC_API_KEY'], user: '501:20' });
  const mounts = a.filter((x, i) => a[i - 1] === '-v');
  assert.deepEqual(mounts, ['/p/core:/opt/ccs/plugins/ccs-core:ro', '/repo/.ccs/contain/r1/in:/work/in:ro', '/repo/.ccs/contain/r1/out:/work/out']);
  assert.ok(a.includes('ALL') && a.includes('net') && a.includes('ANTHROPIC_API_KEY'));
  assert.deepEqual(parseArgs(['--until', '07:00', '--egress', 'a.example,b.example']).args, ['--until', '07:00']);
});

test('only ccs branches come back, and a branch changed here meanwhile is kept', async () => {
  const { d } = makeRepo(); const { d: inner } = makeRepo();
  g(inner, 'fetch', '-q', d, 'main'); g(inner, 'reset', '-q', '--hard', 'FETCH_HEAD');
  g(d, 'branch', 'ccs/001-mine'); g(inner, 'branch', 'ccs/001-mine');
  const sent = await refsUnder(d, 'refs/heads/ccs');
  g(inner, 'commit', '-qm', 'run work', '--allow-empty');
  g(inner, 'branch', '-f', 'ccs/001-mine'); g(inner, 'branch', 'ccs/batch-r1');
  const main = g(d, 'rev-parse', 'main');
  g(d, 'checkout', '-q', 'ccs/001-mine'); g(d, 'commit', '-qm', 'by hand', '--allow-empty'); g(d, 'checkout', '-q', 'main');
  const mine = g(d, 'rev-parse', 'ccs/001-mine');
  const bundle = join(tmp(), 'out.bundle');
  g(inner, 'bundle', 'create', bundle, 'refs/heads/main', 'refs/heads/ccs/001-mine', 'refs/heads/ccs/batch-r1');
  const r = await importBranches(d, bundle, sent, 'r1');
  assert.deepEqual(r.updated, ['ccs/batch-r1']); assert.equal(r.kept[0].branch, 'ccs/001-mine');
  assert.equal(g(d, 'rev-parse', 'ccs/001-mine'), mine); assert.equal(g(d, 'rev-parse', 'main'), main);
});

test('returned records: no symlinks are followed, and batch state is checked', () => {
  const out = tmp(), host = tmp(), secret = join(tmp(), 'secret');
  writeFileSync(secret, 'x'); mkdirSync(join(out, 'run/logs'), { recursive: true });
  writeFileSync(join(out, 'run/ledger.jsonl'), '{}'); symlinkSync(secret, join(out, 'run/logs/leak'));
  copyRecords(join(out, 'run'), join(host, 'r'));
  assert.ok(existsSync(join(host, 'r/ledger.jsonl'))); assert.ok(!existsSync(join(host, 'r/logs/leak')));
  writeFileSync(join(out, 'batch.json'), JSON.stringify({ branch: 'main', base: 'main' }));
  assert.equal(importState(join(out, 'batch.json'), host, 'main'), false);
  writeFileSync(join(out, 'batch.json'), JSON.stringify({ branch: 'ccs/batch-r1', base: 'main', leftOut: { '001-a': 'why' } }));
  assert.equal(importState(join(out, 'batch.json'), host, 'main'), true);
});

test('the proxy refuses hosts that are not listed', async () => {
  const port = 41000 + (process.pid % 1000);
  const p = spawn('node', [join(core, 'container/proxy.mjs')], { env: { ...process.env, CCS_ALLOW_HOSTS: 'api.anthropic.com', CCS_PROXY_PORT: String(port) } });
  try {
    const connect = target => new Promise((res, rej) => {
      const q = http.request({ port, host: '127.0.0.1', method: 'CONNECT', path: target });
      q.on('connect', (r, sock) => { sock.destroy(); res(r.statusCode); }); q.on('error', rej); q.end();
    });
    let code; for (let i = 0; i < 50 && code === undefined; i++) code = await connect('evil.example:443').catch(() => new Promise(r => setTimeout(r, 100)));
    assert.equal(code, 403);
    assert.equal(await connect('api.anthropic.com:22'), 403);
  } finally { p.kill(); }
});

test('hand-off: branches, batch state, ledger and report come back from a contained run', () => {
  const { d } = makeRepo();
  const bin = tmp();
  symlinkSync(join(here, 'fixtures/fake-docker.mjs'), join(bin, 'docker')); symlinkSync(FAKE, join(bin, 'claude'));
  const main = g(d, 'rev-parse', 'main');
  const out = execFileSync('node', [join(core, 'bin/ccs-contain.mjs'), '--repo', d, '--run-id', 'c1', '--no-install', '--budget-usd', '10'], {
    encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ANTHROPIC_API_KEY: 'test', CCS_PASS_ENV: 'FAKE_*' } });
  assert.match(out, /Branches updated:.*ccs\/batch-c1/);
  assert.equal(g(d, 'rev-parse', 'main'), main);
  assert.match(g(d, 'show', 'ccs/batch-c1:specs/001-demo/tasks.md'), /- \[x\] T001/);
  assert.equal(JSON.parse(readFileSync(join(d, '.ccs/batch.json'), 'utf8')).branch, 'ccs/batch-c1');
  assert.match(readFileSync(join(d, 'ccs-reports/latest.html'), 'utf8'), /001-demo/);
  assert.ok(!existsSync(join(d, '.ccs/contain/c1')), 'staging removed');
  assert.ok(!existsSync(join(d, '.ccs/run.lock')), 'lock released');
});

test('a report is named after its folder, never after what the ledger says', () => {
  const host = tmp(), runDir = join(host, 'runs', 'r9'); mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, 'ledger.jsonl'), JSON.stringify({ ev: 'run_start', runId: '../../escaped', ts: 'garbage' }) + '\n');
  const file = writeReport({ ledgerPath: join(runDir, 'ledger.jsonl'), outDir: join(host, 'reports') });
  assert.equal(file, join(host, 'reports', 'r9.html'));
  assert.ok(!existsSync(join(host, 'escaped.html')) && !existsSync(join(host, '..', 'escaped.html')));
});

test('the proxy reads the TLS server name, so a listed host cannot front for another', async () => {
  const hello = servername => new Promise(res => {
    const srv = net.createServer(s => s.once('data', d => { res(d); s.destroy(); srv.close(); })).listen(0, () => {
      const c = tls.connect({ port: srv.address().port, host: '127.0.0.1', servername }); c.on('error', () => {}); });
  });
  assert.equal(serverName(await hello('registry.npmjs.org')), 'registry.npmjs.org');
  assert.equal(serverName(Buffer.from('GET / HTTP/1.1\r\n')), null);
  assert.equal(serverName((await hello('a.example')).subarray(0, 20)), undefined);
});

test('a container that dies leaves the work done so far, and says so', () => {
  const { d } = makeRepo({ tasks: oneTask('T001', 'T002') });
  const bin = tmp();
  symlinkSync(join(here, 'fixtures/fake-docker.mjs'), join(bin, 'docker')); symlinkSync(FAKE, join(bin, 'claude'));
  let out = '';
  try {
    execFileSync('node', [join(core, 'bin/ccs-contain.mjs'), '--repo', d, '--run-id', 'c2', '--no-install', '--budget-usd', '10'], {
      encoding: 'utf8', stdio: 'pipe', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ANTHROPIC_API_KEY: 'test', CCS_PASS_ENV: 'FAKE_*,CCS_CHECKPOINT_MS',
        CCS_CHECKPOINT_MS: '100', FAKE_KILL_AFTER: 'T001', FAKE_BEHAVIOR: JSON.stringify({ T002: ['slow'] }) } });
  } catch (e) { out = String(e.stdout); }
  assert.match(out, /cut off/);
  assert.throws(() => execFileSync('node', [join(core, 'bin/ccs-contain.mjs'), '--repo', d, '--recover', 'c2'], { stdio: 'pipe' }), e => /nothing to recover/.test(String(e.stderr)));
  assert.match(g(d, 'show', 'ccs/001-demo:src/T001.txt'), /impl T001/);
  assert.ok(existsSync(join(d, '.ccs/runs/c2/ledger.jsonl')));
});

test('the import never rewinds a branch without a backup, and refuses the model credential', async () => {
  const { d } = makeRepo(), { d: inner } = makeRepo();
  g(inner, 'fetch', '-q', d, 'main'); g(inner, 'reset', '-q', '--hard', 'FETCH_HEAD');
  g(d, 'checkout', '-qb', 'ccs/batch-old'); g(d, 'commit', '-qm', 'finished work', '--allow-empty'); g(d, 'checkout', '-q', 'main');
  const old = g(d, 'rev-parse', 'ccs/batch-old');
  const sent = await refsUnder(d, 'refs/heads/ccs');
  g(inner, 'branch', 'ccs/batch-old');
  g(inner, 'checkout', '-qb', 'ccs/001-leak'); writeFileSync(join(inner, 'k.txt'), 'sk-test-0123456789abcdef'); g(inner, 'add', '.'); g(inner, 'commit', '-qm', 'add');
  g(inner, 'rm', '-q', 'k.txt'); g(inner, 'commit', '-qm', 'remove');
  const bundle = join(tmp(), 'out.bundle');
  g(inner, 'bundle', 'create', bundle, 'refs/heads/ccs/batch-old', 'refs/heads/ccs/001-leak');
  const r = await importBranches(d, bundle, sent, 'r1', ['sk-test-0123456789abcdef']);
  assert.equal(g(d, 'rev-parse', r.backups[0].backup), old);
  assert.equal(r.held[0].branch, 'ccs/001-leak'); assert.ok(!(await refsUnder(d, 'refs/heads/ccs')).has('refs/heads/ccs/001-leak'));
});

test('a batch that touches workflow files or holds a secret is not pushed', async () => {
  const { d } = makeRepo({ tasks: oneTask('T001'), withOrigin: true });
  const first = run(d, 'r1', { FAKE_WRITE: JSON.stringify({ '.github/workflows/x.yml': 'on: push\n' }) }); assert.equal((await first.done).code, 0);
  const push = (...a) => execFileSync('node', [PR, '--repo', d, ...a], { stdio: 'pipe', encoding: 'utf8', env: { ...process.env, PATH: `${GHDIR}:${process.env.PATH}`, FAKE_GH_LOG: first.logs.gh } });
  assert.match(push('--summary'), /Check these first[\s\S]*x\.yml/);
  assert.throws(() => push(), e => /accept-sensitive/.test(String(e.stderr)));
  g(d, 'checkout', '-q', 'main');
  const wt = join(d, '.ccs/worktrees/batch');
  writeFileSync(join(wt, 'k.env'), `KEY=${'AKIA'}ABCDEFGHIJKLMNOP\n`); g(wt, 'add', 'k.env'); g(wt, 'commit', '-qm', 'k'); g(wt, 'rm', '-q', 'k.env'); g(wt, 'commit', '-qm', 'unk');
  assert.throws(() => push('--accept-sensitive'), e => /possible secrets/.test(String(e.stderr)));
  assert.equal(g(d, 'ls-remote', '--heads', 'origin', 'ccs/*'), '');
});

test('--recover imports what a killed host process left behind', () => {
  const { d } = makeRepo();
  const out = join(d, '.ccs/contain/c3/out'); mkdirSync(out, { recursive: true });
  g(d, 'branch', 'ccs/001-demo'); g(d, 'bundle', 'create', join(out, 'repo.bundle'), 'ccs/001-demo'); g(d, 'branch', '-qD', 'ccs/001-demo');
  writeFileSync(join(d, '.ccs/contain/c3/host.json'), JSON.stringify({ base: 'main', sent: [] }));
  const log = execFileSync('node', [join(core, 'bin/ccs-contain.mjs'), '--repo', d, '--recover', 'c3'], { encoding: 'utf8' });
  assert.match(log, /Branches updated: ccs\/001-demo/);
  assert.ok(!existsSync(join(d, '.ccs/contain/c3')));
});

test('a feature with work the run did not accept is named, and not pushed unasked', async () => {
  const { d } = makeRepo({ tasks: oneTask('T001'), withOrigin: true });
  const first = run(d, 'r1'); assert.equal((await first.done).code, 0);
  const file = join(d, '.ccs/batch.json'), state = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...state, leftOut: { '001-demo': 'T009 failed' } }));
  const push = (...a) => execFileSync('node', [PR, '--repo', d, ...a], { stdio: 'pipe', encoding: 'utf8', env: { ...process.env, PATH: `${GHDIR}:${process.env.PATH}`, FAKE_GH_LOG: first.logs.gh } });
  assert.match(push('--summary'), /WARNING[\s\S]*partly in this PR[\s\S]*T009 failed/);
  assert.throws(() => push(), e => /accept-partial/.test(String(e.stderr)));
  assert.match(push('--accept-partial'), /Opened/);
});

test('a ccs branch a person has checked out is found before a run, not after it', async () => {
  const { d } = makeRepo(); g(d, 'branch', 'ccs/batch-r1'); g(d, 'branch', 'ccs/001-demo');
  assert.deepEqual(await foreignCheckouts(d), []);
  const other = join(tmp(), 'look'); g(d, 'worktree', 'add', '-q', other, 'ccs/batch-r1');
  assert.deepEqual((await foreignCheckouts(d)).map(x => x.branch), ['ccs/batch-r1']);
  g(d, 'update-ref', 'refs/ccs-incoming/r2/batch-r1', 'HEAD');
  assert.match(execFileSync('node', [PR, '--repo', d, '--summary'], { encoding: 'utf8' }), /not applied[\s\S]*refs\/ccs-incoming\/r2\/batch-r1/);
});
