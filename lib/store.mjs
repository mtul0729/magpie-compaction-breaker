import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pluginVersion } from "./version.mjs";

const STATE_VERSION = 1;
const MAX_EVENT_BYTES = 1024 * 1024;
const MAX_SESSIONS = 500;

export function resolveDataDir(options = {}) {
  if (typeof options.dataDir === "string" && options.dataDir.trim()) return options.dataDir;
  const base = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie");
  return join(base, "compaction-breaker");
}

export function statePath(dir) {
  return join(dir, "state.json");
}

export function loadState(dir) {
  const file = statePath(dir);
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (parsed && parsed.version === STATE_VERSION && parsed.sessions && typeof parsed.sessions === "object") {
      return parsed;
    }
  } catch {
    // Missing or broken state is a fresh state, never a failed request.
  }
  return { version: STATE_VERSION, pluginVersion: pluginVersion(), sessions: {} };
}

export function saveState(dir, state) {
  state.pluginVersion = pluginVersion();
  mkdirSync(dir, { recursive: true });
  const file = statePath(dir);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state)}\n`);
  renameSync(tmp, file);
}

export function pruneState(state, now = Date.now(), maxAgeDays = 7) {
  const cutoff = now - maxAgeDays * 24 * 60 * 60 * 1000;
  const entries = Object.entries(state.sessions);
  for (const [key, session] of entries) {
    if (!session || typeof session !== "object" || (session.lastSeenAt || 0) < cutoff) {
      delete state.sessions[key];
    }
  }
  const over = Object.keys(state.sessions).length - MAX_SESSIONS;
  if (over > 0) {
    Object.entries(state.sessions)
      .sort((a, b) => (a[1].lastSeenAt || 0) - (b[1].lastSeenAt || 0))
      .slice(0, over)
      .forEach(([key]) => delete state.sessions[key]);
  }
}

export function sessionKey(ctx = {}) {
  const session = typeof ctx.session === "string" ? ctx.session.trim() : "";
  if (session) return session.slice(0, 200);
  const agent = ctx.caller?.agent || ctx.agent || "unknown";
  return `${agent}:${ctx.cwd || ""}`;
}

export function shortHash(value) {
  return createHash("sha256").update(String(value)).digest("hex").slice(0, 12);
}

function safeFileName(value) {
  return String(value).replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
}

export function writeCheckpoint(dir, details) {
  const checkpoints = join(dir, "checkpoints");
  mkdirSync(checkpoints, { recursive: true });
  const stamp = new Date(details.now || Date.now()).toISOString().replace(/[:.]/g, "-");
  const stage = details.stage === "blocked" ? "blocked" : "warning";
  const file = join(
    checkpoints,
    `${stamp}-${safeFileName(details.agent || "agent")}-${shortHash(details.session || "session")}.md`
  );
  const lines = [
    stage === "blocked" ? "# Compaction breaker blocked a compaction" : "# Compaction breaker warning",
    "",
    `- time: ${new Date(details.now || Date.now()).toISOString()}`,
    `- agent: ${details.agent || "unknown"}`,
    `- session: ${details.session || "unknown"}`,
    `- model: ${details.model || "unknown"}`,
    `- cwd: ${details.cwd || "unknown"}`,
    `- stage: ${stage}`,
    `- plugin version: ${pluginVersion()}`,
    `- auto compactions in window: ${details.autoCompactions || 0}`,
    `- low-yield compactions in a row: ${details.churnStreak ?? details.fastStreak ?? 0}`,
    `- cause: ${details.cause || "unknown"}`,
    `- context refill ratio: ${Number.isFinite(details.refillRatio) && details.refillRatio > 0 ? `${Number(details.refillRatio).toFixed(1)}x` : "unknown"}`,
    `- context rebuilt: ${Number.isFinite(details.refillFraction) ? `${Math.round(details.refillFraction * 100)}% of the working window` : "unknown"}`,
    `- previous compaction freed: ${Number.isFinite(details.freedFraction) && details.freedFraction >= 0 ? `${Math.round(details.freedFraction * 100)}%` : "unknown"}`,
    `- refill tokens: ${Number.isFinite(details.refillTokens) ? Math.round(details.refillTokens) : "unknown"}`,
    `- refill minutes: ${Number.isFinite(details.refillMinutes) ? Number(details.refillMinutes).toFixed(1) : "unknown"}`,
    `- requests in cycle: ${details.requestsBetween ?? "unknown"}`,
    `- largest single request: ${details.maxStepTokens ? `+${Math.round(details.maxStepTokens)} (${Math.round((details.dominantShare || 0) * 100)}% of refill)` : "unknown"}`,
    `- usage lookup: ${details.usageReason || "ok"}`,
    `- trips this session: ${details.tripCount || 0}`,
    `- last compaction signal: ${details.reason || "unknown"}`,
    "",
    "## What happened",
    "",
    stage === "blocked"
      ? "This session kept compacting above the warning threshold after a warning was issued, so this compaction was stopped."
      : "This session crossed the compaction warning threshold. This compaction was allowed; no work was blocked.",
    "The point of the checkpoint is to keep the useful context from being lost on the next compaction.",
    ""
  ];
  if (stage === "blocked") {
    lines.push(
      "## Fill this in before resuming",
      "",
      "1. Current goal, in one sentence.",
      "2. What is done and verified; the command or test that proves it.",
      "3. What has been ruled out and must not be retried.",
      "4. The next concrete step.",
      "5. Files that must not be re-read in full; the small ranges that matter.",
      "",
      "Write this checkpoint in the language the user writes in; keep it short and concrete.",
      "",
      "Then report to the user and wait for a decision.",
      ""
    );
  } else {
    lines.push(
      "## Add one line before continuing",
      "",
      "If the task is continuing, append one line: current goal + next concrete step.",
      "If this is a new task with nothing worth saving yet, skip this checkpoint and keep going.",
      "",
      "Write in the language the user writes in; keep it to one line.",
      "",
      "Then continue with the next concrete step, keeping reads narrow.",
      ""
    );
  }
  if (details.captureQuery && details.query) {
    lines.push("## Last user query", "", `> ${String(details.query).slice(0, 500)}`, "");
  }
  writeFileSync(file, lines.join("\n"));
  return file;
}

export function listCheckpoints(dir) {
  const checkpoints = join(dir, "checkpoints");
  if (!existsSync(checkpoints)) return [];
  return readdirSync(checkpoints)
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => join(checkpoints, name));
}

export function appendEvent(dir, event) {
  try {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "events.jsonl");
    if (existsSync(file) && statSync(file).size > MAX_EVENT_BYTES) {
      writeFileSync(file, "");
    }
    const record = { ...event, pluginVersion: event.pluginVersion || pluginVersion() };
    appendFileSync(file, `${JSON.stringify(record)}\n`);
  } catch {
    // Telemetry must never fail a request.
  }
}

export function readEvents(dir) {
  try {
    const file = join(dir, "events.jsonl");
    return readFileSync(file, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .flatMap((line) => {
        try {
          const event = JSON.parse(line);
          return event && typeof event === "object" ? [event] : [];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}
