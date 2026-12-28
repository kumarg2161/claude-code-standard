// The host side of contained runs and the egress proxy. Docker itself is not needed here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { writeFileSync, mkdirSync, mkdtempSync, existsSync, symlinkSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { g, makeRepo, RUN, FAKE } from './helpers.mjs';
import { dockerArgs, parseArgs } from '../plugins/ccs-core/bin/ccs-contain.mjs';
import { refsUnder, importBranches, copyRecords, importState } from '../plugins/ccs-core/bin/lib/handback.mjs';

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
