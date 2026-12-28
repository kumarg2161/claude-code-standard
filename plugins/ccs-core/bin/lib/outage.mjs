// A rate limit, outage or account problem says nothing about the work, so it never counts as a failed attempt.
// Only the CLI's own error messages count, so a session that merely mentions "500" is an ordinary failure.
const PASSING = /^\s*API Error:?\s*(429|5\d\d|.*(overloaded|timed? ?out|connection|ECONN|ETIMEDOUT|ENOTFOUND|fetch failed|rate.?limit))/i;
// Needs a person, or hours: waiting a few minutes is pointless.
const ACCOUNT = /^\s*(You(['’]ve| have) (hit|reached) your .*limit|Claude (AI )?usage limit|Credit balance is too low|Invalid API key|OAuth token|Not logged in|API Error:?\s*40[13])/i;

// 'retry', 'account' or null.
export function outageKind(stdout) {
  try {
    const j = JSON.parse(stdout); if (!j.is_error) return null;
    const text = String(j.result || '');
    return ACCOUNT.test(text) ? 'account' : PASSING.test(text) ? 'retry' : null;
  } catch { return null; }
}
