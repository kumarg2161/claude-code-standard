#!/usr/bin/env node
// Run ccs-run inside a container: its own clone, no host files or logins, and network only to listed hosts.
//   node ccs-contain.mjs [ccs-run flags] [--egress host,host] [--credential-file <file>]
//   node ccs-contain.mjs --recover <run-id>     take back the work of a run that was cut off
// Needs Docker and ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN (`claude setup-token`). Branches come back to this
// repository; nothing is pushed.
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync, rmSync, lstatSync, readdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import * as G from './lib/git.mjs';
import { run, isMain } from './lib/proc.mjs';
import { takeLock } from './lib/lock.mjs';
import { findPlugins, pluginName } from './lib/plugins.mjs';
import { refsUnder, importBranches, copyRecords, importState, foreignCheckouts } from './lib/handback.mjs';
import { Ledger } from './lib/ledger.mjs';
import { syncBatch } from './lib/sync.mjs';
import { writeReport } from './ccs-report.mjs';

const PLUGIN = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOSTS = ['api.anthropic.com', 'registry.npmjs.org', 'registry.yarnpkg.com'];
const CREDENTIALS = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'];
const die = (msg, code = 2) => { console.error(msg); process.exit(code); };

export function parseArgs(argv) {
  const c = { repo: process.cwd(), base: null, egress: [], credentialFile: null, pluginDirs: [], runId: null, args: [], dryRun: false, recover: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => argv[++i] ?? die(`${a} needs a value`);
    if (a === '--repo') c.repo = resolve(next());
    else if (a === '--base') c.base = next();
    else if (a === '--egress') c.egress.push(...next().split(',').map(s => s.trim()).filter(Boolean));
    else if (a === '--credential-file') c.credentialFile = resolve(next());
    else if (a === '--plugin-dir') c.pluginDirs.push(resolve(next()));
    else if (a === '--run-id') c.runId = next();
    else if (a === '--recover') c.recover = next();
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

// Name and content of everything a build could COPY.
const filesUnder = dir => readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  .flatMap(e => (e.isDirectory() ? filesUnder(join(dir, e.name)) : e.isFile() ? [`${join(dir, e.name)}\0${readFileSync(join(dir, e.name), 'base64')}`] : []));

// .claude/ccs-run.json, as far as the host needs it. Values that reach docker are checked.
export function projectSettings(repo) {
  let o = {};
  const file = join(repo, '.claude/ccs-run.json');
  if (existsSync(file)) { try { o = JSON.parse(readFileSync(file, 'utf8')) || {}; } catch { die(`.claude/ccs-run.json is not valid JSON`); } }
  const node = o.container?.node == null ? null : String(o.container.node);
  if (node && !/^\d+(\.\d+){0,2}$/.test(node)) die(`container.node must be a version number, such as "24"`);
  const dockerfile = o.container?.dockerfile || null;
  // Under .claude/ a change to it is held for a person before it is pushed; it is built here, with open network.
  if (dockerfile && (!resolve(repo, dockerfile).startsWith(`${resolve(repo, '.claude')}/`) || !existsSync(join(repo, dockerfile)))) die(`container.dockerfile must name a file under .claude/`);
  const egress = [o.egress || []].flat().map(String);
  const bad = egress.find(h => !/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(h));
  if (bad) die(`not a host name in "egress": ${bad}`);
  return { node, dockerfile, egress, passEnv: o.passEnv || [] };
}

async function main() {
  const c = parseArgs(process.argv.slice(2));
  const repo = await G.toplevel(c.repo);
  if (!repo) die('not inside a git repository');
  if (c.credentialFile) for (const l of readFileSync(c.credentialFile, 'utf8').split('\n')) {
    const m = l.match(/^\s*(?:export\s+)?([A-Z_]+)\s*=\s*["']?([^"'\s]+)/);
    if (m && CREDENTIALS.includes(m[1])) process.env[m[1]] = m[2];
  }
  if (c.recover) {
    if (!/^[\w.-]+$/.test(c.recover) || !existsSync(join(repo, '.ccs', 'contain', c.recover, 'host.json'))) die(`nothing to recover for run ${c.recover}`);
    takeLock(repo);
    // A killed host process leaves its containers behind, and the run inside may still be working.
    const id = c.recover.toLowerCase().replace(/[^a-z0-9]/g, '');
    const docker = (...a) => run('docker', a, { timeoutMs: 60000, graceMs: 2000 });
    if ((await docker('ps', '-q', '--filter', `name=^ccs-run-${id}$`)).stdout.trim()) die(`run ${c.recover} is still going. Wait for it, or stop it with: docker stop -t 60 ccs-run-${id}`);
    await docker('rm', '-f', `ccs-run-${id}`, `ccs-proxy-${id}`); await docker('network', 'rm', `ccs-int-${id}`);
    await handBack(repo, c.recover, CREDENTIALS.map(k => process.env[k]));
    return;
  }
  const creds = CREDENTIALS.filter(k => process.env[k]);
  if (!creds.length && !c.dryRun) die(`set ${CREDENTIALS.join(' or ')} (or --credential-file); your login is not copied into the container`);
  const docker = (...a) => run('docker', a, { timeoutMs: 60000, graceMs: 2000 });
  if ((await docker('info')).code !== 0) die('Docker is not running. Start it, then try again.');
  takeLock(repo);
  const busy = c.dryRun ? [] : await foreignCheckouts(repo);
  if (busy.length) die(`switch away from ${busy.map(b => `${b.branch} (in ${b.wt})`).join(', ')} first: the run could not apply its work to a branch you have checked out`);

  const base = c.base || await G.defaultBase(repo);
  if (!base || !(await G.branchExists(repo, base))) die(`base branch not found (${base}); pass --base`);
  if (!c.dryRun && !c.args.includes('--new-batch')) {
    const s = await syncBatch(repo);
    if (s.message) console.log(s.message);
    if (!s.ok && !s.offline) die(s.message);
  }
  const runId = c.runId || new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const id = runId.toLowerCase().replace(/[^a-z0-9]/g, '');

  const settings = projectSettings(repo);
  c.egress.push(...settings.egress);
  const version = JSON.parse(readFileSync(join(PLUGIN, '.claude-plugin/plugin.json'), 'utf8')).version;
  const build = async (tag, file, context, args = []) => {
    if ((await docker('image', 'inspect', tag)).code === 0) return tag;
    console.log(`Building ${tag} (first run only)...`);
    execFileSync('docker', ['build', '-t', tag, '-f', file, ...args.flatMap(a => ['--build-arg', a]), context], { stdio: 'inherit' });
    return tag;
  };
  const hash = (...parts) => createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 8);
  const recipe = readFileSync(join(PLUGIN, 'container/Dockerfile'), 'utf8');
  const nodeArgs = settings.node ? [`NODE_VERSION=${settings.node}`] : [];
  // A changed Dockerfile or Node version builds a new image.
  let image = await build(`ccs-runner:${version}-${hash(recipe, ...nodeArgs)}`, join(PLUGIN, 'container/Dockerfile'), join(PLUGIN, 'container'), nodeArgs);
  const base_image = image; // the proxy enforces the host list, so it never runs on anything the project built
  if (settings.dockerfile) { // a project's own tools, built on top: `ARG CCS_BASE` then `FROM ${CCS_BASE}`
    const file = join(repo, settings.dockerfile);
    image = await build(`ccs-project:${hash(image, ...filesUnder(dirname(file)))}`, file, dirname(file), [`CCS_BASE=${image}`]);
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
  writeFileSync(join(io, 'host.json'), JSON.stringify({ base, sent: [...sent] })); // outside what the container can see
  writeFileSync(join(io, 'in/job.json'), JSON.stringify({ base, runId, user, args: [...c.args, ...packArgs] }));

  const pass = settings.passEnv;
  const proxyUrl = 'http://ccs-proxy:3128';
  const passed = Object.keys(process.env).filter(k => pass.some(p => (p.endsWith('*') ? k.startsWith(p.slice(0, -1)) : k === p)));
  const env = [...creds, ...passed,
    `TZ=${Intl.DateTimeFormat().resolvedOptions().timeZone}`, // so --until 07:00 means your 07:00
    `HTTPS_PROXY=${proxyUrl}`, `HTTP_PROXY=${proxyUrl}`, `https_proxy=${proxyUrl}`, `http_proxy=${proxyUrl}`, `npm_config_proxy=${proxyUrl}`, `npm_config_https_proxy=${proxyUrl}`,
    `YARN_HTTP_PROXY=${proxyUrl}`, `YARN_HTTPS_PROXY=${proxyUrl}`, // Yarn 2+ ignores the variables above
    'NO_PROXY=localhost,127.0.0.1,::1', 'no_proxy=localhost,127.0.0.1,::1', // tests talk to their own servers
    'COREPACK_NPM_REGISTRY=https://registry.npmjs.org', 'COREPACK_ENABLE_DOWNLOAD_PROMPT=0',
    `CCS_PROXY=${proxyUrl}`, 'NODE_USE_ENV_PROXY=1', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1',
    'NODE_OPTIONS=--disable-warning=UNDICI-EHPA', // that warning floods every log
    ...(pass.length ? [`CCS_PASS_ENV=${pass.join(',')}`] : [])];

  const network = `ccs-int-${id}`, proxy = `ccs-proxy-${id}`, name = `ccs-run-${id}`;
  const uid = process.getuid?.() ?? 1000, gid = process.getgid?.() ?? 1000;
  let code = 1;
  const must = async (...a) => { const r = await docker(...a); if (r.code !== 0) throw new Error(`docker ${a[0]} failed: ${r.stderr.trim()}`); };
  try {
    // No route out. "isolated" (Docker 27.1+) also gives the network no address on the host side, which --internal
    // alone leaves reachable on Linux.
    if ((await docker('network', 'create', '--internal', '-o', 'com.docker.network.bridge.gateway_mode_ipv4=isolated', network)).code !== 0) {
      console.log('This Docker is too old to isolate the network from the host: services listening on the host may be reachable.');
      await must('network', 'create', '--internal', network);
    }
    await must('run', '-d', '--name', proxy, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '-e', `CCS_ALLOW_HOSTS=${[...HOSTS, ...c.egress].join(',')}`,
      '-v', `${PLUGIN}:/opt/ccs/plugins/ccs-core:ro`, base_image, 'node', '/opt/ccs/plugins/ccs-core/container/proxy.mjs');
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

  await handBack(repo, runId, creds.map(k => process.env[k]));
  process.exit(code ?? 1);
}

// Take back only what we expect. The staging folder is kept until everything in it has been read.
async function handBack(repo, runId, secrets = []) {
  const io = join(repo, '.ccs', 'contain', runId);
  const host = JSON.parse(readFileSync(join(io, 'host.json'), 'utf8'));
  const runDir = join(repo, '.ccs', 'runs', runId), bundleFile = join(io, 'out/repo.bundle');
  const complete = existsSync(join(io, 'out/complete'));
  copyRecords(join(io, 'out/run'), runDir);
  let ok = true, notApplied = [];
  if (existsSync(bundleFile) && lstatSync(bundleFile).isFile()) { // a directory here would be a repository, not a bundle
    try {
      const { updated, kept, backups, held } = await importBranches(repo, bundleFile, new Map(host.sent), runId, secrets);
      if (updated.length) console.log(`Branches updated: ${updated.join(', ')}`);
      notApplied = [...kept, ...held.map(h => ({ ...h, secret: true }))];
      for (const k of kept) console.log(`Kept your ${k.branch} (changed or checked out here); the run's version is ${k.incoming}`);
      for (const k of backups) console.log(`${k.branch} was rewritten by the run; its previous tip is ${k.backup}`);
      for (const k of held) console.log(`NOT imported: ${k.branch} contains your model credential. Rotate it now. The commits are at ${k.incoming}; do not push them.`);
    } catch (e) { console.error(e.message); ok = false; }
  }
  importState(join(io, 'out/batch.json'), repo, host.base);
  if (existsSync(join(runDir, 'ledger.jsonl'))) {
    for (const k of notApplied) new Ledger(join(runDir, 'ledger.jsonl')).add('not_applied', k);
    try { console.log(`Report: ${writeReport({ ledgerPath: join(runDir, 'ledger.jsonl'), outDir: join(repo, 'ccs-reports') })}`); }
    catch (e) { console.error(`could not write the report: ${e.message}`); }
  }
  if (!complete) console.log('The run was cut off; this is the work saved up to then. Start another run to continue.');
  if (ok) rmSync(io, { recursive: true, force: true });
  else console.log(`The run's files are kept in ${io}; retry with --recover ${runId}`);
}

if (isMain(import.meta.url)) main().catch(e => die(e.stack || String(e), 1));
