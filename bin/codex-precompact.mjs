#!/usr/bin/env node
import { readFileSync } from "node:fs";
import {
  appendEvent,
  loadState,
  pruneState,
  resolveDataDir,
  saveState,
  writeCheckpoint
} from "../lib/store.mjs";

const DEFAULTS = {
  mode: "enforce",
  threshold: 3,
  windowMinutes: 10,
  cooldownMinutes: 30,
  maxRejects: 1
};

function numberFromEnv(name, fallback, min) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, value);
}

function options() {
  return {
    mode: String(process.env.COMPACTION_BREAKER_CODEX_MODE || DEFAULTS.mode).toLowerCase(),
    threshold: Math.max(2, numberFromEnv("COMPACTION_BREAKER_THRESHOLD", DEFAULTS.threshold, 2)),
    windowMinutes: numberFromEnv("COMPACTION_BREAKER_WINDOW_MINUTES", DEFAULTS.windowMinutes, 1),
    cooldownMinutes: numberFromEnv("COMPACTION_BREAKER_COOLDOWN_MINUTES", DEFAULTS.cooldownMinutes, 0),
    maxRejects: numberFromEnv("COMPACTION_BREAKER_MAX_REJECTS", DEFAULTS.maxRejects, 0),
    dataDir: process.env.COMPACTION_BREAKER_DATA_DIR || ""
  };
}

function nowMs() {
  const value = Number(process.env.COMPACTION_BREAKER_NOW);
  return Number.isFinite(value) && value > 0 ? value : Date.now();
}

function emit(result) {
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

function sessionFor(state, key, now) {
  const existing = state.sessions[key];
  if (existing && typeof existing === "object") return existing;
  return {
    createdAt: now,
    lastSeenAt: now,
    compactionTimes: [],
    tripUntil: 0,
    tripCount: 0,
    rejects: 0,
    lastCheckpoint: ""
  };
}

function stopReason(times, options, checkpoint) {
  const minutes = options.windowMinutes;
  return [
    `compaction-breaker: ${times.length} automatic compactions within ${minutes} minutes for this session.`,
    `A checkpoint was written to ${checkpoint}.`,
    "Fill it in (current goal, verified work, ruled-out directions, next step, files not to re-read), then resume.",
    "The next automatic compaction in this window is allowed."
  ].join(" ");
}

function decide(payload) {
  const optionsNow = options();
  if (optionsNow.mode === "off") return { continue: true };
  if (String(payload.trigger || "") !== "auto") return { continue: true };

  const sessionId = String(payload.session_id || "unknown").slice(0, 200);
  const key = `precompact:${sessionId}`;
  const now = nowMs();
  const dir = resolveDataDir({ dataDir: optionsNow.dataDir });
  const state = loadState(dir);
  pruneState(state, now);

  const session = sessionFor(state, key, now);
  state.sessions[key] = session;
  session.lastSeenAt = now;

  if (session.tripUntil && now >= session.tripUntil) {
    session.tripUntil = 0;
    session.rejects = 0;
  }

  const windowMs = optionsNow.windowMinutes * 60 * 1000;
  const times = (Array.isArray(session.compactionTimes) ? session.compactionTimes : []).filter(
    (at) => Number.isFinite(at) && at > now - windowMs
  );
  times.push(now);
  session.compactionTimes = times;

  if (times.length >= optionsNow.threshold && !session.tripUntil) {
    session.tripUntil = now + optionsNow.cooldownMinutes * 60 * 1000;
    session.tripCount = (session.tripCount || 0) + 1;
    session.rejects = 0;
    session.lastCheckpoint = writeCheckpoint(dir, {
      now,
      agent: "codex",
      session: sessionId,
      model: payload.model || "",
      cwd: payload.cwd || "",
      fastStreak: times.length,
      tripCount: session.tripCount,
      reason: "precompact-auto"
    });
    appendEvent(dir, {
      at: new Date(now).toISOString(),
      event: "codex-precompact-trip",
      agent: "codex",
      session: sessionId,
      fastStreak: times.length,
      tripCount: session.tripCount,
      checkpoint: session.lastCheckpoint
    });
  }

  let blocked = false;
  if (session.tripUntil && now < session.tripUntil && (session.rejects || 0) < optionsNow.maxRejects) {
    session.rejects = (session.rejects || 0) + 1;
    blocked = optionsNow.mode === "enforce";
  }

  saveState(dir, state);
  if (!blocked) return { continue: true };
  return { continue: false, stopReason: stopReason(times, optionsNow, session.lastCheckpoint) };
}

try {
  const input = readFileSync(0, "utf8");
  const payload = JSON.parse(input);
  emit(decide(payload));
} catch (error) {
  // A breaker must never break a session: any failure lets compaction run.
  emit({ continue: true });
}
