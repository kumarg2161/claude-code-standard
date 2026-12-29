// Parser for specs/<feature>/tasks.md. Shared by ccs-run, ccs-lint and ccs-report.
// Format is documented in templates/tasks.md. Zero dependencies (Node >= 20).

const TASK_RE = /^- \[( |x|X)\] (T\d{3,})\s+(.*)$/;
const AC_RE = /^AC:\s*(AC-[\w.]+)\s*(\(negative\))?\s*(.*?)\s*\|\s*check:\s*(.+?)\s*$/i;
const TAG_RE = /^\[([^\]]+)\]\s*/;

export function parseTasks(markdown) {
  const lines = markdown.split(/\r?\n/);
  const tasks = [];
  let phase = '';
  let cur = null;
  const problems = [];

  const flush = () => {
    if (cur && !cur.hasDeps) problems.push({ line: cur.line, msg: `${cur.id} has no "deps:" field (use "deps: none")` });
    if (cur) { delete cur.hasDeps; tasks.push(cur); }
    cur = null;
  };

  let inComment = false;
  lines.forEach((full, i) => {
    const n = i + 1;
    // Blank out HTML comments (template docs contain sample task lines); keeps line numbers intact.
    let raw = full;
    if (inComment) {
      const end = raw.indexOf('-->');
      if (end < 0) return;
      raw = raw.slice(end + 3); inComment = false;
    }
    raw = raw.replace(/<!--.*?-->/g, '');
    const open = raw.indexOf('<!--');
    if (open >= 0) { raw = raw.slice(0, open); inComment = true; }
    const h = raw.match(/^##\s+(Phase[^\n]*)$/);
    if (h) { flush(); phase = h[1].trim(); return; }
    if (/^#{1,3}\s/.test(raw) && !raw.startsWith('## Phase')) {
      if (!/^#{3,}\s/.test(raw)) { flush(); phase = null; } // the lists after the phases are prose about tasks
      return;
    }

    const t = raw.match(TASK_RE);
    if (t) {
      flush();
      let rest = t[3];
      const tags = [];
      let m;
      while ((m = rest.match(TAG_RE))) { tags.push(m[1]); rest = rest.slice(m[0].length); }
      const story = tags.find(x => /^US\d+$/i.test(x)) || null;
      const kind = tags.find(x => ['setup', 'found', 'polish'].includes(x.toLowerCase())) || null;
      const parallel = tags.some(x => x.toUpperCase() === 'P');
      const component = tags.find(x =>
        !/^US\d+$/i.test(x) && x.toUpperCase() !== 'P' && !['setup', 'found', 'polish'].includes(x.toLowerCase())) || null;
      cur = {
        id: t[2], done: t[1].toLowerCase() === 'x', story, kind, component, parallel,
        title: rest.trim(), acs: [], deps: [], autonomy: null, reason: null, phase, line: n,
      };
      return;
    }

    // A checkbox that is not a task line would otherwise vanish, and its feature would ship without it.
    if (/^\s*([-*+]|\d+[.)])\s*(\*\*)?\[[ xX~-]?\]/.test(raw) || (phase && /^[-*+]\s+(\*\*)?T\d{3,}\b/.test(raw))) {
      flush();
      problems.push({ line: n, msg: `unreadable task line (need "- [ ] T001 [tags] title"): ${raw.trim().slice(0, 80)}` });
      return;
    }

    if (cur && /^\s{2,}\S/.test(raw)) {
      const s = raw.trim();
      if (/^AC:/i.test(s)) {
        const a = s.match(AC_RE);
        if (a) cur.acs.push({ id: a[1], negative: !!a[2], text: a[3].trim(), check: a[4].trim() });
        else problems.push({ line: n, msg: `unparseable AC line (need "AC: AC-n.m [(negative)] text | check: cmd"): ${s.slice(0, 80)}` });
        return;
      }
      const d = s.match(/deps:\s*(.*?)(?=\s{2,}autonomy:|\s+autonomy:|$)/i);
      if (d) cur.hasDeps = true;
      if (d) cur.deps = d[1].trim().toLowerCase() === 'none' || d[1].trim() === ''
        ? [] : d[1].split(/[,\s]+/).map(x => x.trim()).filter(Boolean);
      const a = s.match(/autonomy:\s*(auto|human)\b(?:\s*\(reason:\s*(.*?)\))?/i);
      if (a) { cur.autonomy = a[1].toLowerCase(); cur.reason = a[2] ? a[2].trim() : null; }
      return;
    }
    if (cur && raw.trim() === '') return; // blank line inside a task block is allowed
    if (cur && !/^\s/.test(raw)) flush();
  });
  flush();
  return { tasks, problems };
}

// Next runnable task: pending, autonomy:auto, every dep done, in file order.
export function nextRunnable(tasks, { skip = new Set() } = {}) {
  const done = new Set(tasks.filter(t => t.done).map(t => t.id));
  return tasks.find(t =>
    !t.done && !skip.has(t.id) && t.autonomy === 'auto' && t.deps.every(d => done.has(d))) || null;
}

// Tasks that can never run in this cycle, with the reason (feeds the report).
export function classifyBlocked(tasks, { failed = new Set() } = {}) {
  const byId = new Map(tasks.map(t => [t.id, t]));
  const out = [];
  for (const t of tasks) {
    if (t.done) continue;
    if (t.autonomy === 'human') { out.push({ id: t.id, status: 'SKIPPED-HUMAN', reason: t.reason || 'marked autonomy: human' }); continue; }
    const bad = t.deps.find(d => failed.has(d) || (byId.get(d) && byId.get(d).autonomy === 'human' && !byId.get(d).done));
    if (bad) out.push({ id: t.id, status: 'NOT-STARTED', reason: `depends on ${bad}, which is not done` });
  }
  return out;
}

export function hasCycle(tasks) {
  const g = new Map(tasks.map(t => [t.id, t.deps]));
  const state = new Map();
  const visit = (id, path) => {
    if (state.get(id) === 2) return null;
    if (state.get(id) === 1) return [...path, id];
    state.set(id, 1);
    for (const d of g.get(id) || []) { if (!g.has(d)) continue; const c = visit(d, [...path, id]); if (c) return c; }
    state.set(id, 2);
    return null;
  };
  for (const id of g.keys()) { const c = visit(id, []); if (c) return c; }
  return null;
}

// Open tasks that only a person can unblock: human tasks and everything that depends on one.
export function waitingOnHuman(tasks) {
  const ids = new Set(tasks.filter(t => !t.done && t.autonomy === 'human').map(t => t.id));
  for (let grew = true; grew;) {
    grew = false;
    for (const t of tasks) if (!t.done && !ids.has(t.id) && t.deps.some(d => ids.has(d))) { ids.add(t.id); grew = true; }
  }
  return ids;
}

// A dependency counts as delivered when something is ticked and everything still open waits on a person.
export function isDelivered(tasks) {
  const human = waitingOnHuman(tasks);
  return tasks.some(t => t.done) && tasks.every(t => t.done || human.has(t.id));
}

// "- **Depends on:** 001, 002-slug" in spec.md -> ['001', '002']
export function parseDepends(spec) {
  const line = (String(spec || '').match(/^- \*\*Depends on:\*\*(.*)$/m) || [])[1] || '';
  return line.replace(/<!--.*?(-->|$)/g, '').split(/[,\s]+/).map(x => (x.match(/^(\d{3,})/) || [])[1]).filter(Boolean);
}

// Dependencies first, otherwise by number. `deps` maps feature dir -> numbers it depends on. Cycles come back separately.
export function orderFeatures(deps) {
  const names = [...deps.keys()].sort();
  const byNum = n => names.find(f => f.startsWith(`${n}-`));
  const order = [], cyclic = new Set(), seen = new Map();
  const visit = (f, path) => {
    if (seen.get(f) === 2) return;
    if (seen.get(f) === 1) { for (const x of path.slice(path.indexOf(f))) cyclic.add(x); return; }
    seen.set(f, 1);
    for (const n of deps.get(f)) { const d = byNum(n); if (d) visit(d, [...path, f]); }
    seen.set(f, 2); order.push(f);
  };
  for (const f of names) visit(f, []);
  return { order: order.filter(f => !cyclic.has(f)), cyclic: [...cyclic] };
}
