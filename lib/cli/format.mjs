export function age(ms) {
  if (!ms) return "-";
  const seconds = Math.round((Date.now() - ms) / 1000);
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  return `${Math.round(seconds / 3600)}h ago`;
}

const EVENT_KEYS = new Set([
  "at",
  "event",
  "agent",
  "session",
  "fastStreak",
  "tripCount",
  "pluginVersion",
  "checkpoint"
]);

export function formatEvent(event) {
  const parts = [event.at || "-", event.event || "unknown"];
  if (event.agent) parts.push(`agent=${event.agent}`);
  if (event.session) parts.push(`session=${event.session}`);
  if (event.fastStreak !== undefined) parts.push(`churn=${event.fastStreak}`);
  if (event.tripCount !== undefined) parts.push(`trips=${event.tripCount}`);
  if (event.pluginVersion) parts.push(`v${event.pluginVersion}`);
  if (event.checkpoint) parts.push(`checkpoint=${event.checkpoint}`);
  for (const [key, value] of Object.entries(event)) {
    if (EVENT_KEYS.has(key) || value === undefined) continue;
    parts.push(`${key}=${typeof value === "object" ? JSON.stringify(value) : value}`);
  }
  return parts.join("  ");
}
