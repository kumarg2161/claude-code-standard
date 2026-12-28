#!/usr/bin/env node
// Stand-in for docker: "run" executes the container's entry script here, with /work pointing at the mounted folders.
// It tests the hand-off between host and container, not the isolation.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';

const a = process.argv.slice(2);
if (a[0] !== 'run' || a.includes('-d')) process.exit(0); // info, image, network, logs, rm, and the proxy
const work = mkdtempSync(join(tmpdir(), 'ccs-work-')), env = { ...process.env, CCS_WORK: work, CCS_CONTAINER: '1', HOME: join(work, 'home') };
let entry;
for (let i = 0; i < a.length; i++) {
  if (a[i] === '-v') { const [from, to] = a[++i].split(':'); if (to.startsWith('/work/')) symlinkSync(from, join(work, to.slice(6)));
    if (to === '/opt/ccs/plugins/ccs-core') entry = join(from, 'container/entry.mjs'); }
  else if (a[i] === '-e') { const [k, ...v] = a[++i].split('='); if (v.length && k !== 'HOME') env[k] = v.join('='); }
}
process.exit(spawnSync('node', [resolve(dirname(entry), 'entry.mjs')], { env, stdio: 'inherit' }).status ?? 1);
