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
  const familyKeys = new Set([query]);
  if (query.startsWith("precompact:")) {
    familyKeys.add(query.slice("precompact:".length));
  } else {
    familyKeys.add(`precompact:${query}`);
  }
  const family = rows.filter(([key]) => familyKeys.has(key));
  if (family.length === 1) return { key: family[0][0], session: family[0][1] };
  if (family.length > 1) {
    const preferred =
      family.find(([, session]) => sessionStatus(session) === "tripped") ||
      family.find(([, session]) => sessionStatus(session) === "warned") ||
      family[0];
    const related = family.filter(([key]) => key !== preferred[0]).map(([key]) => key);
    return { key: preferred[0], session: preferred[1], related };
  }

  const matches = rows.filter(([key]) => key.includes(query));
  if (matches.length === 1) return { key: matches[0][0], session: matches[0][1] };
  if (matches.length > 1) {
    return { error: "ambiguous", matches: matches.map(([key]) => key) };
  }
  return { error: "missing" };
}
