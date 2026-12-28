// A rate limit or API outage says nothing about the work: wait and try again instead of counting a failed attempt.
// Only the CLI's own error messages count, so a session that merely mentions "500" is an ordinary failure.
const PATTERN = /^\s*(API Error:?\s*(429|5\d\d|.*(overloaded|timed? ?out|connection|ECONN|ETIMEDOUT|ENOTFOUND|fetch failed|rate.?limit))|Claude (AI )?usage limit)/i;

export function isOutage(stdout) {
  try { const j = JSON.parse(stdout); return !!j.is_error && PATTERN.test(String(j.result || '')); } catch { return false; }
}
