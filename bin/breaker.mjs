#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { loadState, listCheckpoints, resolveDataDir, saveState, statePath } from "../lib/store.mjs";
import { pluginVersion } from "../lib/version.mjs";

const [command = "status", argument] = process.argv.slice(2);
const dir = resolveDataDir({});
const state = loadState(dir);

function sessions() {
  return Object.entries(state.sessions).sort((a, b) => (b[1].lastSeenAt || 0) - (a[1].lastSeenAt || 0));
}

function age(ms) {
  if (!ms) return "-";
  const seconds = Math.round((Date.now() - ms) / 1000);
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  return `${Math.round(seconds / 3600)}h ago`;
}

if (command === "status") {
  console.log(`data: ${dir}`);
  console.log(`state: ${statePath(dir)}`);
  console.log(`plugin: ${pluginVersion()}`);
  const rows = sessions();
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
} else if (command === "checkpoints") {
  for (const file of listCheckpoints(dir)) console.log(file);
} else if (command === "reset") {
  if (!argument) {
    console.error("usage: breaker reset <session|--all>");
    process.exit(2);
  }
  const candidates = argument === "--all" ? sessions() : sessions().filter(([key]) => key.includes(argument));
  if (!candidates.length) {
    console.error(`no session matching ${argument}`);
    process.exit(1);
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
} else if (command === "path") {
  console.log(dir);
} else {
  console.error("usage: breaker [status|checkpoints|path|reset <session|--all>]");
  process.exit(2);
}

if (!existsSync(statePath(dir)) && command === "status") {
  console.log("(state file does not exist yet; the plugin writes it on the first request)");
}
