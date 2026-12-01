const DEFAULT_BASE_URL = "http://127.0.0.1:3425";
const DEFAULT_TIMEOUT_MS = 2000;
const DEFAULT_LIMIT = 500;
const DEFAULT_MIN_REFILL_TOKENS = 20_000;
const DEFAULT_MIN_REFILL_FRACTION = 0.5;
const DEFAULT_MIN_FREED_FRACTION = 0.25;
const DEFAULT_MAX_REQUESTS = 5;
const MATCH_EARLY_MS = 60 * 1000;
const MATCH_LATE_MS = 15 * 60 * 1000;

function positive(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function rowTime(row) {
  const value = Date.parse(row?.t || "");
  return Number.isFinite(value) ? value : 0;
}

function tokenCount(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function nonNegative(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

function fraction(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(1, Math.max(0, number));
}

export function tokenTotal(row) {
  return tokenCount(row?.in) + tokenCount(row?.cache_read) + tokenCount(row?.cache_write);
}

export function isCompactionRow(row) {
  if (!row) return false;
  if (row.subagent) return false;
  if (row.session_role && !["main", "unknown"].includes(row.session_role)) return false;
  return row.compaction === true || row.kind === "compact";
}

export function isOrdinaryRow(row) {
  if (!row || isCompactionRow(row)) return false;
  if (typeof row.kind === "string" && row.kind !== "chat") return false;
  if (row.session_role && !["main", "unknown"].includes(row.session_role)) return false;
  if (row.subagent) return false;
  return rowTime(row) > 0 && tokenTotal(row) > 0;
}

function closestCompaction(rows, previousAt, now) {
  let best = null;
  let bestDistance = Infinity;
  for (const row of rows) {
    if (!isCompactionRow(row)) continue;
    const time = rowTime(row);
    if (time > now) continue;
    const delta = time - previousAt;
    if (delta < -MATCH_EARLY_MS || delta > MATCH_LATE_MS) continue;
    const distance = Math.abs(delta);
    if (distance < bestDistance) {
      best = row;
      bestDistance = distance;
    }
  }
  return best;
}

function firstOrdinaryAfter(rows, after, before) {
  let best = null;
  let bestTime = Infinity;
  for (const row of rows) {
    const time = rowTime(row);
    if (time <= after || time > before || time >= bestTime || !isOrdinaryRow(row)) continue;
    best = row;
    bestTime = time;
  }
  return best;
}

function lastOrdinaryBefore(rows, before) {
  let best = null;
  let bestTime = 0;
  for (const row of rows) {
    const time = rowTime(row);
    if (time > before || time <= bestTime || !isOrdinaryRow(row)) continue;
    best = row;
    bestTime = time;
  }
  return best;
}

export function analyzeRefill(rows, options = {}) {
  const session = String(options.session || "");
  const previousAt = Number(options.previousAt) || 0;
  const now = Number(options.now) || Date.now();
  const windowMinutes = positive(options.windowMinutes, 10);
  const minRefillTokens = nonNegative(options.minRefillTokens, DEFAULT_MIN_REFILL_TOKENS);
  const minRefillFraction = fraction(options.minRefillFraction, DEFAULT_MIN_REFILL_FRACTION);
  const minFreedFraction = fraction(options.minFreedFraction, DEFAULT_MIN_FREED_FRACTION);
  const maxRequests = positive(options.maxRequests, DEFAULT_MAX_REQUESTS);

  if (!session || !previousAt || !Array.isArray(rows)) {
    return { known: false, reason: "missing-input" };
  }

  const sessionRows = rows
    .filter((row) => row && row.session === session)
    .sort((a, b) => rowTime(a) - rowTime(b));
  const previous = closestCompaction(sessionRows, previousAt, now);
  if (!previous) return { known: false, reason: "previous-compaction-not-found" };

  const previousTime = rowTime(previous);
  const previousPreRow = lastOrdinaryBefore(sessionRows, previousTime);
  const between = sessionRows.filter(
    (row) => isOrdinaryRow(row) && rowTime(row) > previousTime && rowTime(row) <= now
  );
  const after = firstOrdinaryAfter(sessionRows, previousTime, now);
  const current = lastOrdinaryBefore(sessionRows, now);
  if (!after) return { known: false, reason: "post-compaction-baseline-not-found" };
  if (!current || rowTime(current) <= rowTime(previous)) {
    return { known: false, reason: "current-context-not-found" };
  }

  const post = tokenTotal(after);
  const pre = tokenTotal(current);
  if (!post || !pre) return { known: false, reason: "tokens-not-found" };

  const ratio = pre / post;
  const refillTokens = Math.max(0, pre - post);
  const minutes = Math.max(0, (now - previousTime) / 60_000);
  const refillFraction = pre > 0 ? refillTokens / pre : 0;
  const previousPre = previousPreRow ? tokenTotal(previousPreRow) : 0;
  const freedFraction =
    previousPre > 0 ? Math.min(1, Math.max(0, 1 - post / previousPre)) : null;
  const requestsBetween = between.length;

  let maxStepTokens = 0;
  let previousTotal = post;
  for (const row of between) {
    const total = tokenTotal(row);
    maxStepTokens = Math.max(maxStepTokens, Math.max(0, total - previousTotal));
    previousTotal = total;
  }
  const dominantStepShare = refillTokens > 0 ? Math.min(1, maxStepTokens / refillTokens) : 0;

  const fast =
    refillTokens >= minRefillTokens &&
    refillFraction >= minRefillFraction &&
    minutes <= windowMinutes;
  const ineffective = freedFraction !== null && freedFraction < minFreedFraction;
  const stalled =
    ineffective &&
    refillTokens >= minRefillTokens &&
    requestsBetween <= maxRequests &&
    minutes <= windowMinutes;
  const suspicious = fast || stalled;

  let cause = "";
  if (stalled) {
    cause = "ineffective-compaction";
  } else if (fast) {
    cause =
      requestsBetween <= 2 || dominantStepShare >= 0.6 ? "oversized-output" : "context-churn";
  }

  return {
    known: true,
    fast,
    stalled,
    suspicious,
    ineffective,
    cause,
    ratio,
    refillFraction,
    freedFraction,
    refillTokens,
    minutes,
    pre,
    post,
    previousPre,
    requestsBetween,
    maxStepTokens,
    dominantStepShare,
    previousAt: previousTime,
    previousResponse: previous.response_id || previous.rid || "",
    currentAt: rowTime(current)
  };
}

export async function fetchUsageRows(session, options = {}) {
  if (!session) return { ok: false, reason: "missing-session", rows: [] };

  const base = options.baseUrl || process.env.COMPACTION_BREAKER_MAGPIE_URL || DEFAULT_BASE_URL;
  const timeoutMs = positive(options.timeoutMs ?? process.env.COMPACTION_BREAKER_USAGE_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
  const limit = positive(options.limit, DEFAULT_LIMIT);
  const url = new URL("/v1/magpie/usage/requests", base);
  url.searchParams.set("period", "all");
  url.searchParams.set("agent", "codex");
  url.searchParams.set("q", session);
  url.searchParams.set("limit", String(Math.min(limit, 500)));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { accept: "application/json" }
    });
    if (!response.ok) return { ok: false, reason: `http-${response.status}`, rows: [] };
    const body = await response.json();
    if (!body || !Array.isArray(body.rows)) return { ok: false, reason: "bad-body", rows: [] };
    return { ok: true, rows: body.rows };
  } catch (error) {
    const reason = error?.name === "AbortError" ? "timeout" : "network";
    return { ok: false, reason, rows: [] };
  } finally {
    clearTimeout(timer);
  }
}
