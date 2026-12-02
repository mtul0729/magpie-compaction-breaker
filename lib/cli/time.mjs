const UNIT_MS = {
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
  w: 7 * 24 * 60 * 60 * 1000
};

export function parseSince(value, now = Date.now()) {
  const text = String(value).trim();
  const duration = /^(\d+)([smhdw])$/.exec(text);
  if (duration) return now - Number(duration[1]) * UNIT_MS[duration[2]];
  const parsed = Date.parse(text);
  return Number.isNaN(parsed) ? null : parsed;
}

export function toIso(ms) {
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

export function ageSeconds(ms, now = Date.now()) {
  return Number.isFinite(ms) && ms > 0 ? Math.max(0, Math.round((now - ms) / 1000)) : null;
}
