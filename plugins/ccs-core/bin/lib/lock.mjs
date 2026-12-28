// One run per repository at a time, whether it runs on the host or in a container.
import { readFileSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';

export function takeLock(repo) {
  const file = join(repo, '.ccs', 'run.lock');
  const owner = () => { try { return readFileSync(file, 'utf8'); } catch { return ''; } };
  mkdirSync(dirname(file), { recursive: true });
  for (let tries = 0; ; tries++) {
    try { writeFileSync(file, String(process.pid), { flag: 'wx' }); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const pid = Number(owner());
      let alive = false;
      try { if (pid > 0) { process.kill(pid, 0); alive = true; } } catch (k) { alive = k.code === 'EPERM'; }
      if (alive || tries > 0) { console.error(`another run is active (pid ${pid}); if it is not, delete ${file}`); process.exit(2); }
      unlinkSync(file); // left behind by a run that was killed outright
    }
  }
  process.on('exit', () => { try { if (owner() === String(process.pid)) unlinkSync(file); } catch { /* gone */ } });
}
