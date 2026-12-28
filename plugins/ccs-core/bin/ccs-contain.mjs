#!/usr/bin/env node
// Run ccs-run inside a container: its own clone, no host files or logins, and network only to listed hosts.
//   node ccs-contain.mjs [ccs-run flags] [--egress host,host] [--credential-file <file>]
// Needs Docker and ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN (`claude setup-token`). Branches come back to this
// repository; nothing is pushed.
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync, rmSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import * as G from './lib/git.mjs';
import { run, isMain } from './lib/proc.mjs';
import { takeLock } from './lib/lock.mjs';
import { findPlugins, pluginName } from './lib/plugins.mjs';
import { refsUnder, importBranches, copyRecords, importState } from './lib/handback.mjs';
import { writeReport } from './ccs-report.mjs';

const PLUGIN = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOSTS = ['api.anthropic.com', 'registry.npmjs.org'];
const CREDENTIALS = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'];
const die = (msg, code = 2) => { console.error(msg); process.exit(code); };

export function parseArgs(argv) {
  const c = { repo: process.cwd(), base: null, egress: [], credentialFile: null, pluginDirs: [], runId: null, args: [], dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => argv[++i] ?? die(`${a} needs a value`);
    if (a === '--repo') c.repo = resolve(next());
    else if (a === '--base') c.base = next();
    else if (a === '--egress') c.egress.push(...next().split(',').map(s => s.trim()).filter(Boolean));
    else if (a === '--credential-file') c.credentialFile = resolve(next());
    else if (a === '--plugin-dir') c.pluginDirs.push(resolve(next()));
    else if (a === '--run-id') c.runId = next();
    else if (['--claude-bin', '--codex-bin', '--user-settings', '--allow-host', '--no-auto-plugin-dirs'].includes(a)) die(`${a} is not available in a contained run`);
    else { c.args.push(a); if (a === '--dry-run') c.dryRun = true; }
  }
  return c;
}

export function dockerArgs({ name, network, image, plugins, io, env, user }) {
  return ['run', '--rm', '--name', name, '--network', network, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--user', user, '-e', 'HOME=/tmp/home',
    ...plugins.flatMap(p => ['-v', `${p.dir}:/opt/ccs/plugins/${p.name}:ro`]),
    '-v', `${join(io, 'in')}:/work/in:ro`, '-v', `${join(io, 'out')}:/work/out`,
    ...env.flatMap(e => ['-e', e]), // names only for secrets: values are taken from our environment, not the command line
    image, 'node', '/opt/ccs/plugins/ccs-core/container/entry.mjs'];
}

async function main() {
  const c = parseArgs(process.argv.slice(2));
  const repo = await G.toplevel(c.repo);
  if (!repo) die('not inside a git repository');
  if (c.credentialFile) for (const l of readFileSync(c.credentialFile, 'utf8').split('\n')) {
    const m = l.match(/^\s*(?:export\s+)?([A-Z_]+)\s*=\s*["']?([^"'\s]+)/);
    if (m && CREDENTIALS.includes(m[1])) process.env[m[1]] = m[2];
  }
  const creds = CREDENTIALS.filter(k => process.env[k]);
  if (!creds.length && !c.dryRun) die(`set ${CREDENTIALS.join(' or ')} (or --credential-file); your login is not copied into the container`);
  const docker = (...a) => run('docker', a, { timeoutMs: 60000, graceMs: 2000 });
  if ((await docker('info')).code !== 0) die('Docker is not running. Start it, then try again.');
  takeLock(repo);

  const base = c.base || await G.defaultBase(repo);
  if (!base || !(await G.branchExists(repo, base))) die(`base branch not found (${base}); pass --base`);
  const runId = c.runId || new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const id = runId.toLowerCase().replace(/[^a-z0-9]/g, '');

  const version = JSON.parse(readFileSync(join(PLUGIN, '.claude-plugin/plugin.json'), 'utf8')).version;
  const recipe = createHash('sha256').update(readFileSync(join(PLUGIN, 'container/Dockerfile'))).digest('hex').slice(0, 8);
  const image = `ccs-runner:${version}-${recipe}`; // a changed Dockerfile builds a new image
  if ((await docker('image', 'inspect', image)).code !== 0) {
    console.log(`Building ${image} (first run only)...`);
    execFileSync('docker', ['build', '-t', image, join(PLUGIN, 'container')], { stdio: 'inherit' });
  }

  await run('bash', [join(PLUGIN, 'scripts/ensure-ignored.sh')], { cwd: repo, timeoutMs: 15000 });
  const io = join(repo, '.ccs', 'contain', runId);
  mkdirSync(join(io, 'in'), { recursive: true }); mkdirSync(join(io, 'out'), { recursive: true });
  const sent = await refsUnder(repo, 'refs/heads/ccs');
  const bundle = await G.git(repo, ['bundle', 'create', join(io, 'in/repo.bundle'), `refs/heads/${base}`, ...sent.keys()]);
  if (bundle.code !== 0) die(`could not bundle the repository: ${bundle.stderr.trim()}`);
  for (const [from, to] of [['.ccs/batch.json', 'batch.json'], ['.claude/ccs-run.json', 'ccs-run.json'], ['.claude/verify.json', 'verify.json']])
    if (existsSync(join(repo, from))) copyFileSync(join(repo, from), join(io, 'in', to));

  const plugins = (await findPlugins({ core: PLUGIN, extra: c.pluginDirs, repo })).map(dir => ({ dir, name: dir === PLUGIN ? 'ccs-core' : pluginName(dir) }));
  const packArgs = plugins.filter(p => p.name !== 'ccs-core').flatMap(p => ['--plugin-dir', `/opt/ccs/plugins/${p.name}`]);
  const user = { name: await G.gitOut(repo, ['config', 'user.name']) || 'ccs', email: await G.gitOut(repo, ['config', 'user.email']) || 'ccs@localhost' };
  writeFileSync(join(io, 'in/job.json'), JSON.stringify({ base, runId, user, args: [...c.args, ...packArgs] }));

  let pass = []; try { pass = JSON.parse(readFileSync(join(repo, '.claude/ccs-run.json'), 'utf8')).passEnv || []; } catch { /* none */ }
  const proxyUrl = 'http://ccs-proxy:3128';
  const passed = Object.keys(process.env).filter(k => pass.some(p => (p.endsWith('*') ? k.startsWith(p.slice(0, -1)) : k === p)));
  const env = [...creds, ...passed,
    `TZ=${Intl.DateTimeFormat().resolvedOptions().timeZone}`, // so --until 07:00 means your 07:00
    `HTTPS_PROXY=${proxyUrl}`, `HTTP_PROXY=${proxyUrl}`, `https_proxy=${proxyUrl}`, `http_proxy=${proxyUrl}`, `npm_config_proxy=${proxyUrl}`, `npm_config_https_proxy=${proxyUrl}`,
    'NODE_USE_ENV_PROXY=1', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1', ...(pass.length ? [`CCS_PASS_ENV=${pass.join(',')}`] : [])];

  const network = `ccs-int-${id}`, proxy = `ccs-proxy-${id}`, name = `ccs-run-${id}`;
  const uid = process.getuid?.() ?? 1000, gid = process.getgid?.() ?? 1000;
  let code = 1;
  const must = async (...a) => { const r = await docker(...a); if (r.code !== 0) throw new Error(`docker ${a[0]} failed: ${r.stderr.trim()}`); };
  try {
    await must('network', 'create', '--internal', network); // no route out of this network
    await must('run', '-d', '--name', proxy, '--cap-drop', 'ALL', '-e', `CCS_ALLOW_HOSTS=${[...HOSTS, ...c.egress].join(',')}`,
      '-v', `${PLUGIN}:/opt/ccs/plugins/ccs-core:ro`, image, 'node', '/opt/ccs/plugins/ccs-core/container/proxy.mjs');
    await must('network', 'connect', '--alias', 'ccs-proxy', network, proxy);
    console.log(`Contained run ${runId}; network limited to ${[...HOSTS, ...c.egress].join(', ')}`);
    const child = spawn('docker', dockerArgs({ name, network, image, plugins, io, env, user: `${uid}:${gid}` }), { stdio: 'inherit' });
    const stop = sig => { docker('kill', '--signal', sig, name); }; // the runner inside then finishes its report
    process.on('SIGINT', () => stop('SIGINT')); process.on('SIGTERM', () => stop('SIGTERM')); process.on('SIGHUP', () => stop('SIGTERM'));
    code = await new Promise(res => child.on('close', res));
  } finally {
    const denied = (await docker('logs', proxy)).stdout.split('\n').filter(l => l.startsWith('denied '));
    if (denied.length) console.log(`Blocked connections: ${[...new Set(denied.map(l => l.slice(7)))].join(', ')}`);
    await docker('rm', '-f', name, proxy); await docker('network', 'rm', network);
  }

  // ---- take back only what we expect
  const runDir = join(repo, '.ccs', 'runs', runId);
  copyRecords(join(io, 'out/run'), runDir);
  if (existsSync(join(io, 'out/repo.bundle'))) {
    const { updated, kept } = await importBranches(repo, join(io, 'out/repo.bundle'), sent, runId);
    if (updated.length) console.log(`Branches updated: ${updated.join(', ')}`);
    for (const k of kept) console.log(`Kept your ${k.branch} (changed or checked out here); the run's version is ${k.incoming}`);
  }
  importState(join(io, 'out/batch.json'), repo, base);
  if (existsSync(join(runDir, 'ledger.jsonl'))) console.log(`Report: ${writeReport({ ledgerPath: join(runDir, 'ledger.jsonl'), outDir: join(repo, 'ccs-reports') })}`);
  rmSync(io, { recursive: true, force: true });
  process.exit(code ?? 1);
}

if (isMain(import.meta.url)) main().catch(e => die(e.stack || String(e), 1));
