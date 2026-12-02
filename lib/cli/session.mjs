import { sessions } from "./context.mjs";
import { ageSeconds, toIso } from "./time.mjs";

export function sessionStatus(session, now = Date.now()) {
  if (session.tripUntil && session.tripUntil > now) return "tripped";
  if (session.warnedAt) return "warned";
  return "ok";
}

export function statusLabel(status) {
  if (status === "tripped") return "TRIPPED";
  if (status === "warned") return "WARNED";
  return "ok";
}

export function sessionSummary(key, session, now = Date.now()) {
  return {
    key,
    status: sessionStatus(session, now),
    churnStreak: Number(session.churnStreak ?? session.fastStreak ?? 0),
    tripCount: Number(session.tripCount || 0),
    normalTurnsSinceCompaction: Number(session.normalTurnsSinceCompaction || 0),
    lastSeenAt: toIso(session.lastSeenAt),
    lastSeenAgeSeconds: ageSeconds(session.lastSeenAt, now),
    pluginVersion: session.pluginVersion || null,
    lastCheckpoint: session.lastCheckpoint || null,
    state: session
  };
}

export function resolveSession(state, query) {
  const rows = sessions(state);
  const exact = rows.filter(([key]) => key === query);
  if (exact.length) return { key: exact[0][0], session: exact[0][1] };

  const matches = rows.filter(([key]) => key.includes(query));
  if (matches.length === 1) return { key: matches[0][0], session: matches[0][1] };
  if (matches.length > 1) {
    return { error: "ambiguous", matches: matches.map(([key]) => key) };
  }
  return { error: "missing" };
}
