import { existsSync } from "node:fs";
import { sessions } from "./context.mjs";
import { age } from "./format.mjs";
import { sessionStatus, sessionSummary, statusLabel } from "./session.mjs";
import { parseArgs } from "./args.mjs";

const USAGE = "usage: breaker status [--json]";

export function runStatus({ dir, state, stateFile, version }, argv = []) {
  const parsed = parseArgs(argv, { flags: ["json"] });
  if (parsed.error || parsed.positional.length) {
    console.error(parsed.error || USAGE);
    return 2;
  }

  const rows = sessions(state);
  const now = Date.now();
  if (parsed.options.json) {
    console.log(
      JSON.stringify(
        {
          dataDir: dir,
          stateFile,
          stateExists: existsSync(stateFile),
          pluginVersion: version,
          sessions: rows.map(([key, session]) => sessionSummary(key, session, now))
        },
        null,
        2
      )
    );
    return 0;
  }

  console.log(`data: ${dir}`);
  console.log(`state: ${stateFile}`);
  console.log(`plugin: ${version}`);
  if (!rows.length) {
    console.log("no sessions recorded");
  } else {
    for (const [key, session] of rows) {
      const trip = statusLabel(sessionStatus(session, now));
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
