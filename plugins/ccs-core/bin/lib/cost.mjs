// What a finished session cost. One that was cut off reports nothing, so it is charged everything it was allowed.
export function costOf(result, slice) {
  if (result.spawnError) return 0;
  try { const c = JSON.parse(result.stdout).total_cost_usd; if (typeof c === 'number' && c >= 0) return c; } catch { /* no report */ }
  return slice;
}
export const overBudget = stdout => { try { return JSON.parse(stdout).subtype === 'error_max_budget_usd'; } catch { return false; } };
