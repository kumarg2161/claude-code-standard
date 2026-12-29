#!/usr/bin/env node
// Autonomous, time-boxed delivery cycle.
//   node ccs-run.mjs --until 07:00 --budget-usd 40 [--features 001,002] [--base main] [--dry-run] [--new-batch]
// For every APPROVED feature: worktree + branch cut from the batch -> one FRESH headless session per task (retries capped)
// -> deterministic gate -> independent review (fresh session / codex) -> fix loop -> added to the batch branch if clean.
// Nothing is pushed: a person raises one PR for the batch (ccs-pr.mjs). Status comes from files, exit codes and git.
import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ledger } from './lib/ledger.mjs';
import { parseTasks, nextRunnable, classifyBlocked, waitingOnHuman, isDelivered, parseDepends, orderFeatures } from './lib/tasks.mjs';
import { readState, writeState, featureDirs, tasksAt, doneIds, pendingFeatures } from './lib/batch.mjs';
import { run, killAll, tail, isMain } from './lib/proc.mjs';
import { scrubEnv } from './lib/env.mjs';
import { changedFiles, untested, testSettingChanges } from './lib/gate.mjs';
import { installPlan } from './lib/install.mjs';
import { outageKind } from './lib/outage.mjs';
import { takeLock } from './lib/lock.mjs';
import { findPlugins, pluginName } from './lib/plugins.mjs';
import * as G from './lib/git.mjs';
import { reviewOnce, parseVerdict } from './lib/review.mjs';
import { costOf, overBudget } from './lib/cost.mjs';
import { syncBatch } from './lib/sync.mjs';
import { get as httpGet, Agent as HttpAgent } from 'node:http';
import { writeReport } from './ccs-report.mjs';
import { readLedger } from './lib/ledger.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN = resolve(HERE, '..');

// ------------------------------------------------------------------ args
function parseArgs(argv) {
  const c = { until: null, budget: 20, taskBudget: 5, reviewBudget: 3, taskTimeoutMin: 45, maxAttempts: 3, reviewRounds: 2, features: null,
    base: null, dryRun: false, newBatch: false, claudeBin: 'claude', codexBin: 'codex', reviewer: 'auto', model: null, reviewModel: null,
    repo: process.cwd(), install: true, pluginDirs: [], autoPluginDirs: true, runId: null, userSettings: false, acceptTests: [], outageWaits: [60, 300, 900], allowHost: false };
  const need = (i, n) => { if (i + 1 >= argv.length) { console.error(`${n} needs a value`); process.exit(2); } return argv[i + 1]; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--until': c.until = need(i, a); i++; break;
      case '--budget-usd': c.budget = Number(need(i, a)); i++; break;
      case '--task-budget-usd': c.taskBudget = Number(need(i, a)); i++; break;
      case '--review-budget-usd': c.reviewBudget = Number(need(i, a)); i++; break;
      case '--task-timeout-min': c.taskTimeoutMin = Number(need(i, a)); i++; break;
      case '--max-attempts': c.maxAttempts = Number(need(i, a)); i++; break;
      case '--review-rounds': c.reviewRounds = Number(need(i, a)); i++; break;
      case '--features': c.features = need(i, a).split(',').map(s => s.trim()).filter(Boolean); i++; break;
      case '--accept-test-changes': c.acceptTests = need(i, a).split(',').map(s => s.trim()).filter(Boolean); i++; break;
      case '--outage-waits': c.outageWaits = need(i, a).split(',').map(Number).filter(n => n >= 0); i++; break;
      case '--allow-host': c.allowHost = true; break;
      case '--base': c.base = need(i, a); i++; break;
      case '--repo': c.repo = resolve(need(i, a)); i++; break;
      case '--claude-bin': c.claudeBin = need(i, a); i++; break;
      case '--codex-bin': c.codexBin = need(i, a); i++; break;
      case '--reviewer': c.reviewer = need(i, a); i++; break;
      case '--model': c.model = need(i, a); i++; break;
      case '--review-model': c.reviewModel = need(i, a); i++; break;
      case '--run-id': c.runId = need(i, a); i++; break;
      case '--plugin-dir': c.pluginDirs.push(resolve(need(i, a))); i++; break;
      case '--no-auto-plugin-dirs': c.autoPluginDirs = false; break;
      case '--user-settings': c.userSettings = true; break;
      case '--no-install': c.install = false; break;
      case '--dry-run': c.dryRun = true; break;
      case '--new-batch': c.newBatch = true; break;
      case '--no-pr': console.log('--no-pr does nothing now: a run never pushes or opens a PR.'); break;
      case '-h': case '--help': console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 6).join('\n').replace(/^\/\/ ?/gm, '')); process.exit(0);
      default: console.error(`unknown argument: ${a}`); process.exit(2);
    }
  }
  if (!(c.budget > 0)) { console.error('--budget-usd must be > 0'); process.exit(2); }
  c.taskBudget = Math.min(c.taskBudget, c.budget);
  return c;
}

export function parseUntil(s, now = new Date()) {
  if (!s) return null;
  let m = s.match(/^\+(\d+)(m|h)$/); if (m) return now.getTime() + Number(m[1]) * (m[2] === 'h' ? 3600e3 : 60e3);
  m = s.match(/^(\d{1,2}):(\d{2})$/);
  if (m) { const d = new Date(now); d.setHours(Number(m[1]), Number(m[2]), 0, 0); if (d <= now) d.setDate(d.getDate() + 1); return d.getTime(); }
  const t = Date.parse(s); if (Number.isNaN(t)) { console.error(`bad --until: ${s} (use HH:MM, +90m, +8h or an ISO time)`); process.exit(2); }
  return t;
}

// ------------------------------------------------------------------ main
if (isMain(import.meta.url)) main().catch(e => { console.error(e); process.exit(1); });

async function main() {
  const cfg = parseArgs(process.argv.slice(2));
  const repo = await G.toplevel(cfg.repo);
  if (!repo) { console.error('not inside a git repository'); process.exit(2); }
  if (await G.isLinkedWorktree(repo)) { console.error('run ccs-run from the main checkout, not from a linked worktree'); process.exit(2); }

  if (!cfg.dryRun && !cfg.allowHost && process.env.CCS_CONTAINER !== '1') {
    console.error('Unattended runs execute code an agent wrote. Use bin/ccs-contain.mjs (same flags), or pass --allow-host to run it\nas your own user, with your files and logins within reach.');
    process.exit(2);
  }

  // Two runs at once would overwrite each other's batch state and worktrees. A dry run changes neither.
  if (!cfg.dryRun) takeLock(repo);

  const runId = cfg.runId || new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  cfg.runId = runId;
  const runDir = join(repo, '.ccs', 'runs', runId);
  mkdirSync(join(runDir, 'logs'), { recursive: true });
  const ledgerPath = join(runDir, 'ledger.jsonl');
  const L = new Ledger(ledgerPath);
  await run('bash', [join(PLUGIN, 'scripts/ensure-ignored.sh')], { cwd: repo, timeoutMs: 15000, graceMs: 1000 });

  const until = parseUntil(cfg.until);
  const ver = await run(cfg.claudeBin, ['--version'], { timeoutMs: 15000, graceMs: 1000 });
  const st = { aborted: null, spent: 0, stop: null, consecutiveFails: 0, done: 0, failed: 0, finalized: false, status: 'complete' };
  cfg.codexAvailable = cfg.reviewer !== 'claude' && (await run(cfg.codexBin, ['--version'], { timeoutMs: 8000, graceMs: 500 })).code === 0;
  cfg.reviewTimeoutMs = 30 * 60e3;

  const override = readOverride(repo);
  const pass = [...override.passEnv, ...(process.env.CCS_PASS_ENV || '').split(',').filter(Boolean)];
  const forGate = scrubEnv(process.env, { pass });
  cfg.prepare = override.prepare; // e.g. code generation a fresh checkout needs before tests
  cfg.gateEnv = { CI: '1', ...forGate.env }; // test runners then refuse .only and do not watch
  // Lockfile installs may need registry tokens, but package scripts have no business with the model credential.
  cfg.installEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ANTHROPIC_|CLAUDE_CODE_OAUTH)/.test(k)));
  cfg.modelEnv = scrubEnv(process.env, { pass, who: 'model' }).env;
  cfg.codexEnv = scrubEnv(process.env, { pass, who: 'codex' }).env;

  const finalize = (sync = false) => {
    if (st.finalized) return; st.finalized = true;
    try {
      L.add('stop', { reason: st.stop || (st.aborted ? `signal:${st.aborted}` : 'complete') });
      L.add('run_end', { status: st.aborted ? 'aborted' : st.status });
      const f = writeReport({ ledgerPath, outDir: join(repo, 'ccs-reports') });
      console.log(`\nReport: ${f}`);
    } catch (e) { console.error(`report failed: ${e.message}`); }
  };
  const onSignal = sig => { if (st.aborted) return; st.aborted = sig; st.stop = `signal:${sig}`; killAll('SIGINT'); setTimeout(() => killAll('SIGTERM'), 5000).unref(); };
  process.on('SIGINT', () => onSignal('SIGINT')); process.on('SIGTERM', () => onSignal('SIGTERM')); process.on('SIGHUP', () => onSignal('SIGHUP'));
  process.on('uncaughtException', e => { try { L.add('error', { where: 'uncaught', message: String(e && e.stack || e) }); } catch { /* */ } st.status = 'failed'; finalize(true); process.exit(1); });
  process.on('exit', () => finalize(true));

  const base = cfg.base || await G.defaultBase(repo);
  L.add('run_start', { runId, until: until ? new Date(until).toISOString() : null, budgetUsd: cfg.budget, base, claudeVersion: ver.stdout.trim(),
    dryRun: cfg.dryRun, reviewerPref: cfg.reviewer, codexAvailable: cfg.codexAvailable });
  if (forGate.removed.length) L.add('env', { removed: forGate.removed }); // names only, never values

  const shouldStop = () => {
    if (st.aborted) return `signal:${st.aborted}`;
    if (st.stop) return st.stop;
    if (until && Date.now() >= until) return 'time';
    if (st.spent >= cfg.budget - 0.25) return 'budget';
    if (st.consecutiveFails >= 3) return 'consecutive-failures';
    return null;
  };

  // Run one model call, repeating it through an outage. `st.stop` is set when it did not recover.
  const patiently = async (label, call) => {
    for (let i = 0; ; i++) {
      const r = await call();
      if (!r.outage) return r;
      let cost = 0; try { cost = Number(JSON.parse(r.stdout).total_cost_usd) || 0; } catch { /* */ }
      if (cost) { st.spent += cost; L.add('spend', { label, costUsd: cost }); }
      if (r.outage === 'account') {
        st.stop = 'account';
        let why = ''; try { why = String(JSON.parse(r.stdout).result).slice(0, 300); } catch { /* */ }
        L.add('error', { where: 'account', message: why }); console.log(`Stopping: ${why}`); return r;
      }
      const wait = cfg.outageWaits[i];
      if (wait === undefined || (until && Date.now() + wait * 1000 >= until)) { st.stop = wait === undefined ? 'outage' : 'time'; return r; }
      L.add('outage', { label, waitSec: wait });
      console.log(`[${label}] API unavailable; trying again in ${wait}s`);
      for (const end = Date.now() + wait * 1000; Date.now() < end && !st.aborted;) await new Promise(res => setTimeout(res, Math.min(500, end - Date.now())));
      if (shouldStop()) return r;
    }
  };

  try {
    if (!base || !(await G.branchExists(repo, base))) throw new Error(`base branch not found (${base}); pass --base`);
    // ---- which features are APPROVED on the base branch (specs must be committed there)
    const deps = new Map();
    for (const d of await featureDirs(repo, base)) {
      if (cfg.features && !cfg.features.some(f => d === f || d.startsWith(`${f}-`))) continue;
      const spec = await G.showFile(repo, base, `specs/${d}/spec.md`);
      const status = spec && (spec.match(/^- \*\*Status:\*\*\s*([A-Z-]+)/m) || [])[1];
      if (status === 'APPROVED') deps.set(d, parseDepends(spec));
      else L.add('feature_skipped', { feature: d, reason: `spec Status is ${status || 'unknown'} on ${base}, not APPROVED (finish it with /ccs-core:ccs and commit)` });
    }
    const { order, cyclic } = orderFeatures(deps);
    for (const f of cyclic) L.add('feature_skipped', { feature: f, reason: 'its "Depends on" line is part of a cycle' });
    if (!order.length) { st.stop = 'nothing-to-do'; console.log('No APPROVED features to run on', base); }

    if (order.length && !cfg.dryRun && !cfg.newBatch && !process.env.CCS_CONTAINER) { // a contained run is synced by the host before it starts
      const s = await syncBatch(repo);
      if (s.message) console.log(s.message);
      if (!s.ok && !s.offline) throw new Error(s.message);
    }
    const batch = order.length ? await prepareBatch({ cfg, repo, base, L }) : null;
    const pluginDirs = await findPlugins({ core: PLUGIN, extra: cfg.pluginDirs, auto: cfg.autoPluginDirs, claudeBin: cfg.claudeBin, repo });
    L.add('plugins', { loaded: pluginDirs.map(pluginName) });
    console.log(`Plugins: ${pluginDirs.map(pluginName).join(', ')}`);
    const settingsFile = writeRunSettings(override, runDir);

    const planned = [];
    for (const feature of order) {
      if (shouldStop()) break;
      const missing = await missingDeps(repo, batch.ref, deps.get(feature), cfg.dryRun ? planned : []);
      if (missing.length) {
        const reason = `depends on ${missing.join(', ')}, which is not in the batch or ${base}`;
        L.add('feature_skipped', { feature, reason });
        if (!cfg.dryRun) recordOutcome(repo, batch, feature, reason);
        continue;
      }
      planned.push(feature);
      // `base` for a feature is the batch: its worktree, task list and review diff all start there.
      await runFeature({ cfg, repo, base: batch.ref, mainBase: base, batch, feature, L, st, runDir, shouldStop, patiently, pluginDirs, settingsFile });
    }
  } catch (e) {
    st.status = 'failed';
    L.add('error', { where: 'runner', message: e.message });
    console.error(e.message);
  } finally {
    st.stop = st.stop || shouldStop();
    if (['budget', 'time', 'consecutive-failures', 'outage', 'account'].includes(st.stop)) st.status = 'stopped';
    // A night where nothing worked must not look like a good one to whatever started it.
    if (st.failed && !st.done && !st.aborted) st.status = 'failed';
    finalize();
  }
  process.exit(st.aborted ? 130 : st.status === 'failed' || (st.stop === 'account' && !st.done) ? 1 : 0);
}

// ------------------------------------------------------------------ batch
async function missingDeps(repo, ref, numbers, planned) {
  const dirs = await featureDirs(repo, ref);
  const missing = [];
  for (const n of numbers) {
    const dir = dirs.find(d => d.startsWith(`${n}-`));
    if (planned.some(f => f.startsWith(`${n}-`))) continue;
    if (!dir || !isDelivered(await tasksAt(repo, ref, dir))) missing.push(dir || n);
  }
  return missing;
}

// Continue the current batch until the base branch has its work, else start one from base.
async function prepareBatch({ cfg, repo, base, L }) {
  const state = readState(repo);
  let cont = !cfg.newBatch && state?.base === base && await G.branchExists(repo, state.branch);
  if (cont && (await pendingFeatures(repo, base, state.branch)).length === 0) // merged (or empty): reuse only if base contains it
    cont = (await G.git(repo, ['merge-base', '--is-ancestor', state.branch, base])).code === 0;
  const branch = cont ? state.branch : `ccs/batch-${cfg.runId}`;
  if (cfg.dryRun) return { branch, ref: cont ? branch : base };

  const wt = join(repo, '.ccs', 'worktrees', 'batch');
  if (existsSync(wt) && await G.gitOut(wt, ['branch', '--show-current']) !== branch) {
    if ((await G.dirtyFiles(wt)).length) throw new Error(`${wt} has uncommitted changes; commit or remove them first`);
    const r = await G.git(repo, ['worktree', 'remove', '--force', wt]); if (r.code !== 0) throw new Error(`worktree remove failed: ${r.stderr.trim()}`);
  }
  if (!existsSync(wt)) {
    const r = await G.git(repo, cont ? ['worktree', 'add', wt, branch] : ['worktree', 'add', '-b', branch, wt, base]);
    if (r.code !== 0) throw new Error(`worktree add failed: ${r.stderr.trim()}`);
  }
  if (cont) { // newly approved specs are committed on base
    const failed = await mergeRef(wt, base);
    if (failed) throw new Error(`${base} conflicts with the batch branch ${branch} (${failed}). Merge it by hand in ${wt}, or start over with --new-batch.`);
  }
  const batch = { branch, ref: branch, wt, state: { branch, base, leftOut: cont ? state.leftOut || {} : {}, ranges: cont ? state.ranges || {} : {}, removed: cont ? state.removed || [] : [] } };
  writeState(repo, batch.state);
  L.add('batch', { branch, continued: !!cont });
  return batch;
}

function recordOutcome(repo, batch, feature, reason) {
  if (reason) batch.state.leftOut[feature] = reason; else delete batch.state.leftOut[feature];
  writeState(repo, batch.state);
}

// ------------------------------------------------------------------ git bookkeeping
// The runner's own commits are checked: a commit hook or signing prompt can reject them, and work would go unrecorded.
async function commit(wt, paths, message) {
  const add = await G.git(wt, ['add', '--', ...paths]);
  if (add.code === 0 && (await G.git(wt, ['diff', '--cached', '--quiet'])).code === 0) return;
  const r = add.code === 0 ? await G.git(wt, ['commit', '-q', '-m', message]) : add;
  if (r.code !== 0) throw Object.assign(new Error(`git commit "${message}" failed: ${tail(r.stderr || r.stdout, 5)}`), { leaveOut: true });
}

// Merge `ref` into the worktree. When only tasks.md files conflict, keep the incoming text and the ticks from both
// sides: a person ticking a human task sits next to the lines the runner ticked. Returns null, or why it failed.
async function mergeRef(wt, ref) {
  const r = await G.git(wt, ['merge', '--no-edit', '-q', ref]);
  if (r.code === 0) return null;
  const conflicted = (await G.gitOut(wt, ['diff', '--name-only', '--diff-filter=U']) || '').split('\n').filter(Boolean);
  if (conflicted.length && conflicted.every(f => /^specs\/[^/]+\/tasks\.md$/.test(f))) {
    for (const f of conflicted) {
      const ours = await G.gitOut(wt, ['show', `:2:${f}`]);
      let text = await G.gitOut(wt, ['show', `:3:${f}`]);
      for (const id of doneIds(parseTasks(ours || '').tasks)) text = tick(text, id);
      writeFileSync(join(wt, f), `${text}\n`);
      await G.git(wt, ['add', f]);
    }
    if ((await G.git(wt, ['commit', '-q', '--no-edit'])).code === 0) return null;
  }
  await G.git(wt, ['merge', '--abort']);
  return conflicted.length ? `conflicts in ${conflicted.slice(0, 5).join(', ')}` : tail(r.stderr || r.stdout, 3);
}
const tick = (text, id) => text.replace(new RegExp(`^- \\[ \\] ${id}\\b`, 'm'), `- [x] ${id}`);

// ------------------------------------------------------------------ settings
// Optional project extension, read from the main checkout: { "allow": [], "deny": [], "passEnv": [] }
function readOverride(repo) {
  let o = {}; try { o = JSON.parse(rd(join(repo, '.claude/ccs-run.json')) || '{}') || {}; } catch { /* ignore bad file */ }
  return { allow: o.allow || [], deny: o.deny || [], passEnv: o.passEnv || [], prepare: [o.prepare || []].flat() };
}

function writeRunSettings(override, runDir) {
  const base = JSON.parse(readFileSync(join(PLUGIN, 'templates/run-settings.json'), 'utf8'));
  base.permissions.allow.push(...override.allow); base.permissions.deny.push(...override.deny);
  const f = join(runDir, 'settings.json'); writeFileSync(f, JSON.stringify(base, null, 2)); return f;
}

// Headless steps are prompt files, not slash commands: send the text itself. The first line names the step for logs and tests.
function stepPrompt(step, args) {
  const body = readFileSync(join(PLUGIN, 'skills/ccs/steps', `${step}.md`), 'utf8')
    .replaceAll('$ARGUMENTS', () => args).replaceAll('<plugin>', () => PLUGIN);
  return `CCS-${step.toUpperCase()} ${args}\n\nIn any step file you read, <plugin> means ${PLUGIN}\n\n${body}`;
}

function claudeArgs({ cfg, prompt, settingsFile, pluginDirs, budget }) {
  const a = ['-p', prompt, '--output-format', 'json', '--permission-mode', 'acceptEdits', '--permission-prompts', 'none',
    '--settings', settingsFile, '--max-budget-usd', budget.toFixed(2), '--add-dir', PLUGIN];
  if (!cfg.userSettings) a.push('--setting-sources', 'project,local');
  for (const d of pluginDirs) a.push('--plugin-dir', d);
  if (cfg.model) a.push('--model', cfg.model);
  return a;
}

function readVerdict(file) {
  if (!existsSync(file)) return null;
  const m = readFileSync(file, 'utf8').match(/^VERDICT:\s*(PASS|FAIL|BLOCKED)\s*$/m);
  return m ? m[1] : null;
}
const rd = p => (existsSync(p) ? readFileSync(p, 'utf8') : '');

// ------------------------------------------------------------------ feature
async function runFeature(ctx) {
  const { cfg, repo, base, mainBase, batch, feature, L, st, runDir, shouldStop } = ctx;
  const branch = `ccs/${feature}`;
  const wt = join(repo, '.ccs', 'worktrees', feature);
  const tasksRel = `specs/${feature}/tasks.md`;
  try {
    // initial snapshot from base so the report has denominators even for a dry run
    const snapMd = await G.showFile(repo, base, tasksRel) || await G.showFile(repo, mainBase, tasksRel);
    if (!snapMd) { L.add('feature_skipped', { feature, reason: `${tasksRel} missing on ${base}` }); return; }
    const { tasks: snap, problems } = parseTasks(snapMd);
    L.add('feature_start', { feature, branch, worktree: wt, tasks: snap.map(t => ({ id: t.id, title: t.title, story: t.story, component: t.component, done: t.done })) });

    if (problems.length) { // never run a task list that was only partly understood
      const reason = `tasks.md has ${problems.length} unreadable line(s): line ${problems[0].line}, ${problems[0].msg}`;
      if (!cfg.dryRun) recordOutcome(repo, batch, feature, reason);
      L.add('feature_end', { feature, status: 'LEFT-OUT', reason }); return;
    }

    if (cfg.dryRun) {
      for (const b of classifyBlocked(snap)) L.add('task_skipped', { feature, task: b.id, status: b.status, reason: b.reason });
      for (const t of snap.filter(t => !t.done && t.autonomy === 'auto')) L.add('task_skipped', { feature, task: t.id, status: 'NOT-STARTED', reason: 'dry run: would run' });
      L.add('feature_end', { feature, status: 'DRY-RUN' }); return;
    }

    const exists = await G.branchExists(repo, branch);
    const inBatch = new Set(doneIds(snap));
    const onBranch = exists ? doneIds(await tasksAt(repo, branch, feature)) : [];
    const contained = !exists || (await G.git(repo, ['merge-base', '--is-ancestor', branch, base])).code === 0;
    const delivered = onBranch.length > 0 && onBranch.every(id => inBatch.has(id));
    if (isDelivered(snap) && (contained || delivered)) {
      const inBase = new Set(doneIds(await tasksAt(repo, mainBase, feature)));
      recordOutcome(repo, batch, feature, null);
      L.add('feature_end', { feature, status: [...inBatch].every(id => inBase.has(id)) ? 'MERGED' : 'IN-BATCH' }); return;
    }

    // ---- isolation: one worktree + branch per feature, cut from the batch. Main checkout is never touched.
    if (!existsSync(wt)) {
      const args = exists ? ['worktree', 'add', wt, branch] : ['worktree', 'add', '-b', branch, wt, base];
      const r = await G.git(repo, args); if (r.code !== 0) throw new Error(`worktree add failed: ${r.stderr.trim()}`);
    }
    if (exists && delivered && !contained) { // its work arrived another way (squash merge): recut, keeping the old tip
      await G.git(repo, ['update-ref', `refs/ccs-backup/${feature}-${cfg.runId}`, branch]);
      await G.resetHard(wt, base);
    } else if (exists) { // a feature left out earlier: bring it up to date with what has landed since
      // Bookkeeping a previous run could not commit goes in first.
      await commit(wt, [tasksRel, `specs/${feature}/review`].filter(p => existsSync(join(wt, p))), `chore(tasks): record ${feature} progress`);
      const failed = await mergeRef(wt, base);
      if (failed) {
        const reason = `could not merge the batch (${failed}); merge ${base} into ${branch} by hand in ${wt}`;
        recordOutcome(repo, batch, feature, reason);
        L.add('feature_end', { feature, status: 'LEFT-OUT', reason }); return;
      }
    }
    const badInstall = cfg.install && await installDeps(wt, runDir, feature, cfg.installEnv, L);
    if (badInstall) throw Object.assign(new Error(`dependency install failed in ${badInstall.dir} (see logs); ${badInstall.blocked ? 'it looks like a blocked host: add it under "egress" in .claude/ccs-run.json' : 'fix the lockfile or pass --no-install'}`), { leaveOut: true });
    const unprepared = await prepare(cfg, wt, runDir, feature);
    await reportBlocked(feature, L);
    // With no work yet, this is the project's setup and nothing can be built on it.
    if (unprepared && !exists) throw Object.assign(new Error(unprepared), { leaveOut: true });
    if (unprepared) await G.resetHard(wt, await G.head(wt));

    const failedOrBlocked = new Set();
    let ranTasks = false;
    for (;;) {
      if (shouldStop()) break;
      const { tasks } = parseTasks(rd(join(wt, tasksRel)));
      const next = nextRunnable(tasks, { skip: failedOrBlocked });
      if (!next) break;
      const res = await runTask({ ...ctx, wt, branch, task: next });
      if (res.status === 'NOT-RUN') break; // stop condition hit before any attempt: leave it NOT-STARTED
      ranTasks = true;
      if (res.status === 'DONE') { st.done++; st.consecutiveFails = 0; await markDone(wt, tasksRel, next.id); }
      else { failedOrBlocked.add(next.id); if (res.status === 'FAILED') { st.failed++; st.consecutiveFails++; } }
    }

    // ---- everything that did not run, with the reason
    const { tasks: fin } = parseTasks(rd(join(wt, tasksRel)));
    const stopWhy = shouldStop();
    const reported = new Set();
    for (const b of classifyBlocked(fin, { failed: failedOrBlocked })) { L.add('task_skipped', { feature, task: b.id, status: b.status, reason: b.reason }); reported.add(b.id); }
    for (const t of fin) if (!t.done && !reported.has(t.id) && !failedOrBlocked.has(t.id) && t.autonomy === 'auto')
      L.add('task_skipped', { feature, task: t.id, status: 'NOT-STARTED', reason: stopWhy ? `run stopped: ${stopWhy}` : 'not reached' });

    const ahead = Number(await G.gitOut(wt, ['rev-list', '--count', `${base}..HEAD`]) || 0);
    const human = waitingOnHuman(fin);
    const unfinished = fin.filter(t => !t.done && !human.has(t.id)).length;
    if (!ahead) {
      const status = failedOrBlocked.size ? 'FAILED' : 'NOTHING-TO-DO';
      if (unfinished) recordOutcome(repo, batch, feature, `no task landed (${unfinished} unfinished)`);
      L.add('feature_end', { feature, status }); return;
    }
    if (stopWhy && !['time', 'budget', 'consecutive-failures', 'outage', 'account'].includes(stopWhy)) {
      recordOutcome(repo, batch, feature, `run aborted (${stopWhy})`);
      L.add('feature_end', { feature, status: 'ABORTED' }); return;
    }

    await finishFeature({ ...ctx, wt, branch, ranTasks, unfinished, failedCount: failedOrBlocked.size, stopWhy });
  } catch (e) {
    L.add('error', { where: 'feature', feature, message: e.message });
    st.failed++;
    if (e.leaveOut) st.consecutiveFails++; // a repository that rejects commits or installs will do so for every feature
    if (!cfg.dryRun) recordOutcome(repo, batch, feature, e.leaveOut ? e.message : `error: ${e.message}`);
    L.add('feature_end', { feature, status: e.leaveOut ? 'LEFT-OUT' : 'ERROR', reason: e.leaveOut ? e.message : null, error: e.message });
  }
}

// Returns the folder that failed, or null.
async function installDeps(wt, runDir, feature, env, L) {
  mkdirSync(join(runDir, 'logs', feature), { recursive: true });
  for (const p of installPlan(wt)) {
    const r = await run(p.cmd, p.args, { cwd: p.cwd, baseEnv: env, timeoutMs: 15 * 60e3, graceMs: 5000 });
    writeFileSync(join(runDir, 'logs', feature, `install.${p.dir.replace(/\W/g, '_')}.log`), r.stdout + '\n' + r.stderr);
    if (r.spawnError) { // the tool is not here: its tests will say whether that matters
      L.add('install_skipped', { feature, dir: p.dir, reason: `${p.cmd} is not installed` });
      console.log(`[${feature}] skipped install in ${p.dir}: ${p.cmd} is not installed`);
    } else if (r.code !== 0) {
      await reportBlocked(feature, L);
      return { dir: p.dir, blocked: /\b403\b|host not allowed|ENOTFOUND|EAI_AGAIN|ECONNREFUSED/.test(r.stdout + r.stderr) };
    }
  }
  return null;
}

// Returns why it failed, or null. A failure after work exists is reported by the gate, so a fix session or the
// MEDIUM rollback can deal with it.
async function prepare(cfg, wt, runDir, feature) {
  mkdirSync(join(runDir, 'logs', feature), { recursive: true });
  const log = gateLog(runDir, feature, { dir: '.', kind: 'prepare' });
  for (const cmd of cfg.prepare) {
    const r = await run('sh', ['-c', cmd], { cwd: wt, baseEnv: cfg.gateEnv, timeoutMs: 15 * 60e3, graceMs: 5000 });
    writeFileSync(log, `$ ${cmd}\n${r.stdout}\n${r.stderr}`);
    if (r.code !== 0) return `prepare command "${cmd}" failed: ${tail(r.stderr || r.stdout, 3)}`;
  }
  const left = cfg.prepare.length ? await G.dirtyFiles(wt) : [];
  if (!left.length) return null;
  const why = `prepare left files that git does not ignore (${left.slice(0, 3).join('; ')}): add them to .gitignore`;
  writeFileSync(log, why);
  return why;
}

// In a container the proxy knows which hosts it turned away; say so while it can still be tied to a step.
async function reportBlocked(feature, L) {
  const at = process.env.CCS_PROXY;
  if (!at) return;
  const hosts = await new Promise(done => {
    const q = httpGet(`${at}/_ccs/denied`, { agent: new HttpAgent(), timeout: 3000 }, res => {
      let body = ''; res.on('data', x => body += x); res.on('end', () => { try { done(JSON.parse(body)); } catch { done([]); } });
    });
    q.on('error', () => done([])); q.on('timeout', () => { q.destroy(); done([]); });
  });
  if (!hosts.length) return;
  L.add('blocked_hosts', { feature, hosts });
  console.log(`[${feature}] blocked connections so far: ${hosts.join(', ')} (add under "egress" in .claude/ccs-run.json if needed)`);
}

async function markDone(wt, tasksRel, id) {
  const p = join(wt, tasksRel); const s = readFileSync(p, 'utf8');
  const n = tick(s, id);
  if (n === s) return;
  writeFileSync(p, n);
  await commit(wt, [tasksRel], `chore(tasks): mark ${id} done`);
}

// ------------------------------------------------------------------ one task, with retries
async function runTask(ctx) {
  const { cfg, repo, feature, task, wt, L, st, runDir, settingsFile, pluginDirs, shouldStop } = ctx;
  const taskRel = `specs/${feature}/tasks/${task.id}`;
  const logs = join(runDir, 'logs', feature); mkdirSync(logs, { recursive: true });
  let retryNote = null, last = { status: 'NOT-RUN' }, ran = 0;
  const startHead = await G.head(wt);
  // Keep the code and notes of an attempt that did not land, before the tree is reset.
  const keep = async attempt => {
    await G.git(wt, ['add', '-A']);
    let patch = (await G.git(wt, ['diff', '--cached', '--binary', '--no-ext-diff', startHead])).stdout;
    for (const [k, v] of Object.entries(cfg.modelEnv)) if (/^(ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN)$/.test(k) && v.length >= 12) patch = patch.split(v).join('[credential removed]');
    if (patch.trim()) writeFileSync(join(logs, `${task.id}.attempt${attempt}.patch`), patch);
    const src = join(wt, taskRel);
    if (existsSync(src)) { const dst = join(logs, `${task.id}.artifacts`); mkdirSync(dst, { recursive: true });
      for (const f of readdirSync(src)) { try { copyFileSync(join(src, f), join(dst, f)); } catch { /* subdir */ } } }
  };
  const discard = () => G.resetHard(wt, startHead);

  for (let attempt = 1; attempt <= cfg.maxAttempts; attempt++) {
    if (shouldStop()) break;
    const remaining = cfg.budget - st.spent;
    const slice = Math.min(cfg.taskBudget, remaining - 0.1);
    if (slice < 0.5) { st.stop = 'budget'; break; }
    ran++;
    const preHead = await G.head(wt);
    L.add('task_start', { feature, task: task.id, attempt });

    let taskArgs = `${feature} ${task.id}`;
    if (retryNote) { const rel = `.ccs/retry/${task.id}.md`; mkdirSync(join(wt, '.ccs/retry'), { recursive: true }); writeFileSync(join(wt, rel), retryNote); taskArgs += ` retry=${rel}`; }
    const r = await ctx.patiently(`${feature} ${task.id}`, async () => {
      await G.resetHard(wt, preHead); // nothing from an interrupted try carries over
      const x = await run(cfg.claudeBin, claudeArgs({ cfg, prompt: stepPrompt('run-task', taskArgs), settingsFile, pluginDirs, budget: slice }), { cwd: wt, baseEnv: cfg.modelEnv, timeoutMs: cfg.taskTimeoutMin * 60e3, graceMs: 30000 });
      return { ...x, outage: await G.head(wt) === preHead && outageKind(x.stdout) };
    });
    if (r.outage) { ran--; break; } // never came back: the task was not tried, so it is not a failure
    writeFileSync(join(logs, `${task.id}.attempt${attempt}.json`), r.stdout);
    if (r.stderr.trim()) writeFileSync(join(logs, `${task.id}.attempt${attempt}.err`), r.stderr);

    const cost = costOf(r, slice);
    let resultText = '', isError = false;
    try { const j = JSON.parse(r.stdout); resultText = String(j.result || ''); isError = !!j.is_error; } catch { resultText = r.stdout; }
    const verdict = readVerdict(join(wt, taskRel, '04-verification.md'));
    const blocked = rd(join(wt, taskRel, 'BLOCKED.md')).trim();
    const headNow = await G.head(wt);
    const dirty = await G.dirtyFiles(wt);
    const committed = headNow && headNow !== preHead;
    const wroteReview = committed && await touchesReview(wt, preHead, feature);

    let status, error = null, reason = null;
    if (blocked) { status = 'BLOCKED'; reason = blocked.slice(0, 600); }
    else if (r.timedOut) { status = 'FAILED'; error = `timed out after ${cfg.taskTimeoutMin} min`; }
    else if (r.spawnError) { status = 'FAILED'; error = `could not start ${cfg.claudeBin}: ${tail(r.stderr, 3)}`; }
    else if (wroteReview) { status = 'FAILED'; error = `it wrote into specs/${feature}/review/, which only the reviewer may do`; }
    else if (verdict === 'PASS' && committed && !dirty.length && !isError) status = 'DONE';
    else {
      status = 'FAILED';
      const why = [];
      if (verdict !== 'PASS') why.push(`verification verdict: ${verdict || 'none (no 04-verification.md)'}`);
      if (!committed) why.push('no commit was produced');
      if (dirty.length) why.push(`uncommitted changes left: ${dirty.slice(0, 5).join('; ')}`);
      if (isError) why.push('session reported is_error');
      error = `${why.join('\n')}\n\n--- verification ---\n${tail(rd(join(wt, taskRel, '04-verification.md')), 40)}\n\n--- session result ---\n${tail(resultText, 15)}`;
    }
    const commit = status === 'DONE' ? headNow : null;
    L.add('task_end', { feature, task: task.id, attempt, status, verdict, exitCode: r.code, costUsd: cost, durationMs: r.durationMs, commit, error, reason });
    st.spent += cost;
    last = { status };
    console.log(`[${feature}] ${task.id} attempt ${attempt}: ${status}${verdict ? ` (${verdict})` : ''}  $${cost.toFixed(2)}  total $${st.spent.toFixed(2)}`);

    if (status === 'DONE') return last;
    await keep(attempt);
    if (status === 'BLOCKED') { await discard(); return last; }
    // retry: keep the evidence, then restore a clean tree so the next session starts fresh
    retryNote = `Previous attempt ${attempt} of ${task.id} failed.\n\n${error}\n\nStart from the code as committed (the working tree was reset). Fix the cause; do not weaken an acceptance criterion.\n`;
    writeFileSync(join(logs, `${task.id}.attempt${attempt}.failure.md`), retryNote);
    await G.resetHard(wt, preHead);
    if (r.timedOut || overBudget(r.stdout)) break; // the same limit would be hit again; do not burn the budget
  }
  if (last.status !== 'DONE') await discard();
  return ran ? last : { status: 'NOT-RUN' };
}

// ------------------------------------------------------------------ deterministic gate
async function runGate({ cfg, wt, base, runDir, feature }) {
  const env = cfg.gateEnv;
  const d = await run('bash', [join(PLUGIN, 'scripts/detect-verify.sh')], { cwd: wt, timeoutMs: 30000, graceMs: 1000 });
  const lines = d.stdout.split('\n').filter(l => l.includes('\t'));
  if (!lines.length) return { ok: false, altered: [], rows: [{ dir: '.', kind: 'detect', exit: 'UNKNOWN' }] };
  const rows = [];
  mkdirSync(join(runDir, 'logs', feature), { recursive: true }); // no task may have run this time
  for (const l of lines) {
    const [dir, , kind, cmd] = l.split('\t');
    if (!['test', 'typecheck', 'lint', 'suite'].includes(kind)) continue;
    const r = await run('sh', ['-c', cmd], { cwd: join(wt, dir), baseEnv: env, timeoutMs: 15 * 60e3, graceMs: 5000 });
    writeFileSync(gateLog(runDir, feature, { dir, kind }), r.stdout + '\n' + r.stderr);
    rows.push({ dir, kind, exit: r.code });
  }
  const changes = await changedFiles(wt, base);
  for (const dir of untested(wt, changes, rows)) rows.push({ dir, kind: 'test', exit: 'MISSING' });
  const accepted = cfg.acceptTests.some(f => feature === f || feature.startsWith(`${f}-`));
  const altered = accepted ? [] : await testSettingChanges(wt, base, changes);
  return { ok: rows.length > 0 && rows.every(x => x.exit === 0), rows, altered };
}

const gateLog = (runDir, feature, x) => join(runDir, 'logs', feature, `gate.${x.dir.replace(/\W/g, '_')}.${x.kind}.log`);
function gateFindings(runDir, feature, gate) {
  const failed = gate.rows.filter(x => Number.isInteger(x.exit) && x.exit !== 0);
  return ['The final gate failed. Each item is CRITICAL: fix the cause so the command passes. Do not weaken, skip or delete a test.',
    ...failed.map((x, i) => `## F-${i + 1} CRITICAL: ${x.kind} failed in \`${x.dir}\` (exit ${x.exit})\n\n\`\`\`\n${tail(rd(gateLog(runDir, feature, x)), 60)}\n\`\`\``)].join('\n\n');
}

// ------------------------------------------------------------------ re-runs
// Only the runner writes review/: a session's own "APPROVED" file must never be taken for a review.
const touchesReview = async (wt, from, feature) => !!(await G.gitOut(wt, ['log', '--format=%H', `${from}..HEAD`, '--', `specs/${feature}/review`]));

// A saved review still counts when no task ran and the review commit is still the tip of the branch.
async function priorReview(wt, feature, batch) {
  const head = await G.head(wt);
  if (!head || (await G.gitOut(wt, ['log', '-1', '--format=%H', '--', `specs/${feature}/review`])) !== head) return null;
  const files = (await G.gitOut(wt, ['show', '--name-only', '--format=', head, '--', `specs/${feature}/review`]) || '').split('\n').filter(Boolean);
  const artifact = files.sort().pop();
  const text = artifact ? rd(join(wt, artifact)) : '';
  const parsed = parseVerdict(text);
  if (parsed.claimed === 'UNPARSEABLE') return null;
  if (!text.includes(`batch: ${batch};`)) return null; // made for another batch, which may have been rejected
  return { ...parsed, artifact, text, round: Number((artifact.match(/round(\d+)/) || [])[1] || 1), reviewer: (text.match(/reviewer: (\w+)/) || [])[1] || 'unknown' };
}

// ------------------------------------------------------------------ review -> fix -> batch
async function finishFeature(ctx) {
  const { cfg, repo, base, batch, feature, wt, branch, L, st, runDir, unfinished, failedCount, stopWhy, settingsFile, pluginDirs } = ctx;
  const gateNow = async () => {
    const unprepared = await prepare(cfg, wt, runDir, feature);
    const before = await G.head(wt);
    const g = unprepared ? { ok: false, altered: [], rows: [{ dir: '.', kind: 'prepare', exit: 1 }] } : await runGate({ cfg, wt, base, runDir, feature });
    if ((await G.dirtyFiles(wt)).length) await G.resetHard(wt, before); // snapshots, reports, `lint --fix`
    L.add('gate', { feature, ok: g.ok, rows: g.rows, altered: g.altered }); return g;
  };
  let gate = await gateNow();
  let verdict = 'NONE';
  // A feature that cannot join the batch whatever a reviewer says gets no paid sessions.
  const hopeless = () => failedCount > 0 || unfinished > 0 || gate.altered.length > 0 || ['time', 'outage', 'account'].includes(ctx.shouldStop());
  const open = list => (list || []).map(({ id, severity, location, issue }) => ({ id, severity, location, issue }));
  const prior = ctx.ranTasks ? null : await priorReview(wt, feature, batch.branch);
  const reused = prior && gate.ok && prior.verdict === 'APPROVED'; // an old verdict says nothing useful while the gate is red
  // A review that asked for changes and was never acted on (budget, time, outage) goes straight to a fix session.
  let carried = prior && prior.verdict === 'CHANGES-REQUIRED' ? prior : null;
  if (reused) {
    verdict = prior.verdict;
    L.add('review', { feature, round: prior.round, reviewer: prior.reviewer, verdict, counts: prior.counts, findings: open(prior.findings), costUsd: 0, artifact: prior.artifact, note: 'reused: nothing changed since the last review' });
  }

  const notes = []; // what fix sessions declined or could not decide
  // One review by a fresh session, recorded and committed. null when the model could not be reached.
  const reviewNow = async round => {
    const rv = await ctx.patiently(`${feature} review`, () => reviewOnce({ wt, feature, base, round, runDir, notes, batch: batch.branch, checks: gate.rows, cfg: { ...cfg, reviewBudget: Math.min(cfg.reviewBudget, cfg.budget - st.spent - 0.1) }, pluginRoot: PLUGIN }));
    if (rv.outage) return null;
    st.spent += rv.costUsd;
    L.add('review', { feature, round, reviewer: rv.reviewer, model: rv.model, verdict: rv.verdict, counts: rv.counts, findings: open(rv.findings), costUsd: rv.costUsd, artifact: rv.artifact, note: rv.note });
    await commit(wt, [`specs/${feature}/review`], `docs(review): independent review round ${round} (${rv.reviewer})`);
    return rv;
  };
  // A fix in a FRESH session that sees only the findings. false when the model could not be reached.
  const fixNow = async (findings, n, cause, slice) => {
    const rel = `.ccs/review/findings-round${n}.md`; mkdirSync(join(wt, '.ccs/review'), { recursive: true });
    writeFileSync(join(wt, rel), `# Findings to fix (round ${n})\n\n${findings}\n`);
    const preHead = await G.head(wt);
    const notesFile = join(wt, '.ccs/review/fix-notes.md'); rmSync(notesFile, { force: true });
    const r = await ctx.patiently(`${feature} fix`, async () => {
      const x = await run(cfg.claudeBin, claudeArgs({ cfg, prompt: stepPrompt('run-fix', `${feature} findings=${rel}`), settingsFile, pluginDirs, budget: slice }), { cwd: wt, baseEnv: cfg.modelEnv, timeoutMs: cfg.taskTimeoutMin * 60e3, graceMs: 30000 });
      return { ...x, outage: outageKind(x.stdout) };
    });
    if (r.outage) return false;
    for (const [, kind, id, text] of rd(notesFile).matchAll(/^\W*(WONTFIX|NEEDS-HUMAN)\s+(F-\d+)\W*(.*)$/gm)) {
      const note = { kind, id, round: n, text: text.slice(0, 500) };
      notes.push(note); L.add('fix_note', { feature, ...note });
    }
    const cost = costOf(r, slice);
    st.spent += cost; L.add('fix', { feature, round: n, cause, costUsd: cost, exitCode: r.code });
    mkdirSync(join(runDir, 'logs', feature), { recursive: true });
    writeFileSync(join(runDir, 'logs', feature, `fix-r${n}.json`), r.stdout);
    if (await touchesReview(wt, preHead, feature)) await G.resetHard(wt, preHead);
    else if ((await G.dirtyFiles(wt)).length) await G.resetHard(wt, await G.head(wt)); // keep commits, drop leftovers
    return true;
  };

  // gate red -> fix; gate green -> review; review asks for changes -> fix. At most --review-rounds fixes in all.
  let last = null, fixes = 0, round = prior ? prior.round + 1 : 1;
  while (!reused && !st.aborted && !hopeless()) {
    let findings, cause;
    if (!gate.ok) {
      if (!gate.rows.some(x => Number.isInteger(x.exit) && x.exit !== 0)) break; // no check to run: nothing a fix session can repair
      cause = 'gate'; findings = gateFindings(runDir, feature, gate);
    } else if (carried) {
      verdict = carried.verdict; cause = 'review'; findings = carried.text; carried = null;
    } else {
      if (st.spent >= cfg.budget - 0.5) { st.stop = st.stop || 'budget'; break; }
      const rv = await reviewNow(round);
      if (!rv) break;
      last = rv; verdict = rv.verdict; round++;
      if (rv.verdict === 'APPROVED' || rv.verdict === 'UNPARSEABLE') break;
      if (!rv.counts.CRITICAL && !rv.counts.HIGH) break; // only MEDIUM/LOW: leave out with findings, do not churn
      cause = 'review'; findings = rv.text;
    }
    if (fixes >= cfg.reviewRounds) break;
    const slice = Math.min(cfg.taskBudget, cfg.budget - st.spent - 0.1); if (slice < 0.5) { st.stop = st.stop || 'budget'; break; }
    fixes++;
    if (!await fixNow(findings, fixes, cause, slice)) break;
    verdict = 'NONE'; // the code changed (or the gate is still red): an earlier verdict no longer covers it
    gate = await gateNow();
  }

  // One attempt at MEDIUM findings on an approved feature. It can only improve it: anything short of a green gate and
  // a fresh approval puts the approved version back.
  if (verdict === 'APPROVED' && last?.counts.MEDIUM && cfg.reviewRounds > 0 && gate.ok && !st.aborted && !hopeless()) {
    const approved = await G.head(wt), approvedGate = gate;
    const attempt = async () => {
      const slice = Math.min(cfg.taskBudget, cfg.budget - st.spent - 0.1);
      if (ctx.shouldStop() || slice < 0.5) return { why: 'no time or budget left' };
      const medium = last.findings.filter(x => x.severity === 'MEDIUM');
      const table = `The review approved this feature. Fix these MEDIUM findings without changing anything else.\n\n| ID | Severity | Location | Issue | Fix |\n|---|---|---|---|---|\n${medium.map(x => x.row).join('\n')}`;
      if (!await fixNow(table, fixes + 1, 'medium', slice)) return { why: 'the fix session could not run' };
      if (await G.head(wt) === approved) return { why: 'the fix session changed nothing' };
      gate = await gateNow();
      if (!gate.ok) return { why: 'the fix broke the checks' };
      if (gate.altered.length) return { why: 'the fix changed how code is tested' };
      if (st.aborted || ctx.shouldStop() || st.spent >= cfg.budget - 0.5) return { why: 'no time or budget left to review the fix' };
      const rv = await reviewNow(round);
      if (!rv) return { why: 'the fix could not be reviewed' };
      return rv.verdict === 'APPROVED' ? { rv } : { why: `the re-review said ${rv.verdict}` };
    };
    const { rv, why } = await attempt();
    if (why) { await G.resetHard(wt, approved); gate = approvedGate; L.add('gate', { feature, ok: gate.ok, rows: gate.rows, altered: gate.altered }); }
    L.add('medium_fix', { feature, kept: !why, reason: why || null, findings: open((rv || last).findings) });
  }

  const reasons = [];
  if (failedCount) reasons.push(`${failedCount} task(s) failed or blocked`);
  else if (unfinished) reasons.push(`${unfinished} task(s) not finished`);
  if (verdict !== 'APPROVED') reasons.push(`independent review: ${verdict !== 'NONE' ? verdict : !gate.ok ? 'not run (gate not green)' : 'not run'}`);
  const missing = gate.rows.filter(x => x.exit === 'MISSING').map(x => x.dir);
  if (missing.length) reasons.push(`no test command for ${missing.join(', ')}`);
  if (!gate.ok) reasons.push('final gate not green');
  if (gate.altered.length) reasons.push(`it changes how code is tested (${gate.altered.join('; ')}): check that, then run with --accept-test-changes ${feature.split('-')[0]}`);
  if (reasons.length && stopWhy) reasons.push(`run stopped: ${stopWhy}`);

  if (!reasons.length && !st.aborted) {
    const before = await G.head(batch.wt);
    const r = await G.git(batch.wt, ['merge', '--ff-only', '-q', branch]);
    if (r.code !== 0) reasons.push(`could not add to the batch: ${tail(r.stderr, 3)}`);
    else {
      const after = await G.head(batch.wt);
      if (after !== before) (batch.state.ranges[feature] ||= []).push([before, after]);
    }
  } else if (st.aborted) reasons.push(`run aborted (${st.aborted})`);
  const reason = reasons.join('; ') || null;
  recordOutcome(repo, batch, feature, reason);
  L.add('feature_end', { feature, status: reason ? 'LEFT-OUT' : 'IN-BATCH', reason });
}
