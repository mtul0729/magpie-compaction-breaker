import { existsSync } from "node:fs";
import { sessions } from "./context.mjs";
import { age } from "./format.mjs";

export function runStatus({ dir, state, stateFile, version }) {
  console.log(`data: ${dir}`);
  console.log(`state: ${stateFile}`);
  console.log(`plugin: ${version}`);
  const rows = sessions(state);
  if (!rows.length) {
    console.log("no sessions recorded");
  } else {
    for (const [key, session] of rows) {
      const trip =
        session.tripUntil && session.tripUntil > Date.now()
          ? "TRIPPED"
          : session.warnedAt
            ? "WARNED"
            : "ok";
      console.log(
        `${trip.padEnd(8)} churn=${String(session.churnStreak ?? session.fastStreak ?? 0).padStart(2)} trips=${String(session.tripCount || 0).padStart(2)} turns=${String(session.normalTurnsSinceCompaction || 0).padStart(2)} ${age(session.lastSeenAt)} v${session.pluginVersion || "-"}  ${key}`
      );
      if (session.lastCheckpoint) console.log(`         checkpoint: ${session.lastCheckpoint}`);
    }
  }

  if (!existsSync(stateFile)) {
    console.log("(state file does not exist yet; the plugin writes it on the first request)");
  }
  return 0;
}
