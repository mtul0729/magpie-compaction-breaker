import { saveState } from "../store.mjs";
import { sessions } from "./context.mjs";

export function runReset({ dir, state }, argv = []) {
  const argument = argv[0];
  if (!argument) {
    console.error("usage: breaker reset <session|--all>");
    return 2;
  }
  const candidates =
    argument === "--all"
      ? sessions(state)
      : sessions(state).filter(([key]) => key.includes(argument));
  if (!candidates.length) {
    console.error(`no session matching ${argument}`);
    return 1;
  }
  for (const [key, session] of candidates) {
    session.fastStreak = 0;
    session.churnStreak = 0;
    session.attemptTimes = [];
    session.compactionTimes = [];
    session.warnedAt = 0;
    session.warnCount = 0;
    session.warnInjectedAt = 0;
    session.blockedAt = 0;
    session.blockedCount = 0;
    session.blockInjectedAt = 0;
    session.tripUntil = 0;
    session.compactionsSeen = 0;
    session.suppressed = false;
    console.log(`reset ${key}`);
  }
  saveState(dir, state);
  return 0;
}
