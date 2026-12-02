import { readEvents } from "../store.mjs";
import { parseArgs } from "./args.mjs";
import { formatEvent } from "./format.mjs";
import { parseSince } from "./time.mjs";

const USAGE = "usage: breaker events [--session <id>] [--since <7d|ISO>] [--limit <n>] [--json]";

export function filterEvents(events, { session, since, limit } = {}) {
  let rows = events.filter((event) => {
    if (session && !String(event.session || "").includes(session)) return false;
    if (since !== undefined && since !== null) {
      const at = Date.parse(event.at);
      if (!Number.isFinite(at) || at < since) return false;
    }
    return true;
  });
  if (limit) rows = rows.slice(-limit);
  return rows;
}

export function runEvents({ dir }, argv = []) {
  const parsed = parseArgs(argv, {
    flags: ["json"],
    values: ["session", "since", "limit"]
  });
  if (parsed.error || parsed.positional.length) {
    console.error(parsed.error || USAGE);
    return 2;
  }

  const since = parsed.options.since ? parseSince(parsed.options.since) : null;
  if (parsed.options.since && since === null) {
    console.error(`invalid --since: ${parsed.options.since}`);
    return 2;
  }
  const limit = parsed.options.limit === undefined ? null : Number(parsed.options.limit);
  if (limit !== null && (!Number.isInteger(limit) || limit < 1)) {
    console.error("--limit must be a positive integer");
    return 2;
  }

  const events = filterEvents(readEvents(dir), {
    session: parsed.options.session,
    since,
    limit
  });
  if (parsed.options.json) {
    console.log(JSON.stringify(events, null, 2));
  } else if (!events.length) {
    console.log("no events recorded");
  } else {
    for (const event of events) console.log(formatEvent(event));
  }
  return 0;
}
