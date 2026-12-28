// A rate limit or API outage says nothing about the work: wait and try again instead of counting a failed attempt.
const PATTERN = /\bAPI Error\b|overloaded|rate.?limit|usage limit|\b(429|500|502|503|529)\b|ECONNRESET|ETIMEDOUT|ENOTFOUND|fetch failed|connection error/i;

export function isOutage(stdout) {
  try { const j = JSON.parse(stdout); return !!j.is_error && PATTERN.test(String(j.result || '')); } catch { return false; }
}
