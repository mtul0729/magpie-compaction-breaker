import { readEvents } from "../store.mjs";
import { parseArgs } from "./args.mjs";
import { age, formatEvent } from "./format.mjs";
import { resolveSession, sessionSummary, statusLabel } from "./session.mjs";

const USAGE = "usage: breaker show <session> [--json]";

function eventsForSession(dir, key) {
  const base = key.startsWith("precompact:") ? key.slice("precompact:".length) : key;
  return readEvents(dir).filter((event) => event.session === base || event.session === key);
}

export function runShow({ dir, state }, argv = []) {
  const parsed = parseArgs(argv, { flags: ["json"] });
  if (parsed.error || parsed.positional.length !== 1) {
    console.error(parsed.error || USAGE);
    return 2;
  }

  const match = resolveSession(state, parsed.positional[0]);
  if (match.error === "ambiguous") {
    console.error(`several sessions match ${parsed.positional[0]}:`);
    for (const key of match.matches) console.error(`  ${key}`);
    return 1;
  }
  if (match.error) {
    console.error(`no session matching ${parsed.positional[0]}`);
    return 1;
  }

  const summary = sessionSummary(match.key, match.session);
  const events = eventsForSession(dir, match.key);
  if (parsed.options.json) {
    console.log(JSON.stringify({ session: summary, related: match.related || [], events }, null, 2));
    return 0;
  }

  console.log(`session: ${match.key}`);
  if (match.related?.length) console.log(`related: ${match.related.join(", ")}`);
  console.log(`status: ${statusLabel(summary.status)}`);
  console.log(`plugin: ${summary.pluginVersion ? `v${summary.pluginVersion}` : "-"}`);
  console.log(`last seen: ${summary.lastSeenAt || "-"} (${age(match.session.lastSeenAt)})`);
  console.log(
    `churn: ${summary.churnStreak} trips: ${summary.tripCount} turns: ${summary.normalTurnsSinceCompaction}`
  );
  if (summary.lastCheckpoint) console.log(`checkpoint: ${summary.lastCheckpoint}`);
  console.log(`events: ${events.length}`);
  for (const event of events) console.log(formatEvent(event));
  return 0;
}
