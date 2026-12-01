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
  warnThreshold: 3,
  blockThreshold: 5,
  windowMinutes: 10,
  warnGraceMinutes: 10,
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
  const warnThreshold = Math.max(2, numberFromEnv("COMPACTION_BREAKER_WARN_THRESHOLD", DEFAULTS.warnThreshold, 2));
  const blockThreshold = Math.max(
    warnThreshold,
    numberFromEnv("COMPACTION_BREAKER_BLOCK_THRESHOLD", DEFAULTS.blockThreshold, 2)
  );
  return {
    mode: String(process.env.COMPACTION_BREAKER_CODEX_MODE || DEFAULTS.mode).toLowerCase(),
    warnThreshold,
    blockThreshold,
    windowMinutes: numberFromEnv("COMPACTION_BREAKER_WINDOW_MINUTES", DEFAULTS.windowMinutes, 1),
    warnGraceMinutes: numberFromEnv("COMPACTION_BREAKER_WARN_GRACE_MINUTES", DEFAULTS.warnGraceMinutes, 0),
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
  if (existing && typeof existing === "object") {
    if (!Number.isFinite(existing.warnedAt)) existing.warnedAt = 0;
    if (!Number.isFinite(existing.warnCount)) existing.warnCount = 0;
    if (!Number.isFinite(existing.warnInjectedAt)) existing.warnInjectedAt = 0;
    if (!Number.isFinite(existing.blockedAt)) existing.blockedAt = 0;
    if (!Number.isFinite(existing.blockedCount)) existing.blockedCount = 0;
    if (!Number.isFinite(existing.blockInjectedAt)) existing.blockInjectedAt = 0;
    return existing;
  }
  return {
    createdAt: now,
    lastSeenAt: now,
    compactionTimes: [],
    warnedAt: 0,
    warnCount: 0,
    warnInjectedAt: 0,
    blockedAt: 0,
    blockedCount: 0,
    blockInjectedAt: 0,
    tripUntil: 0,
    tripCount: 0,
    rejects: 0,
    lastCheckpoint: ""
  };
}

function warningMessage(times, options, checkpoint) {
  const minutes = options.windowMinutes;
  return [
    `compaction-breaker: ${times.length} automatic compactions within ${minutes} minutes.`,
    "This is a warning, not a block.",
    `A checkpoint was written to ${checkpoint}.`,
    `The next automatic compaction is allowed. If this window reaches ${options.blockThreshold} compactions, that compaction will be stopped.`,
    "Converge now: fill in the checkpoint in the user's language, stop re-reading whole files, and reduce large command output."
  ].join(" ");
}

function stopReason(times, options, checkpoint) {
  const minutes = options.windowMinutes;
  return [
    `compaction-breaker: ${times.length} automatic compactions within ${minutes} minutes for this session.`,
    `A warning was already issued at ${options.warnThreshold} compactions; the session did not recover.`,
    `A checkpoint was written to ${checkpoint}.`,
    "Fill it in in the user's language (current goal, verified work, ruled-out directions, next step, files not to re-read), then resume.",
    "The next automatic compaction in this session is allowed after the cooldown."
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
    session.warnedAt = 0;
    session.warnCount = 0;
    session.warnInjectedAt = 0;
    session.blockedAt = 0;
    session.blockedCount = 0;
    session.blockInjectedAt = 0;
  }

  const graceMs = optionsNow.warnGraceMinutes * 60 * 1000;
  if (session.warnedAt && now - session.warnedAt > graceMs) {
    session.warnedAt = 0;
    session.warnCount = 0;
    session.warnInjectedAt = 0;
    session.blockedAt = 0;
    session.blockedCount = 0;
    session.blockInjectedAt = 0;
  }

  const windowMs = optionsNow.windowMinutes * 60 * 1000;
  const times = (Array.isArray(session.compactionTimes) ? session.compactionTimes : []).filter(
    (at) => Number.isFinite(at) && at > now - windowMs
  );
  times.push(now);
  session.compactionTimes = times;

  let warned = false;

  if (!session.tripUntil && session.warnedAt && times.length >= optionsNow.blockThreshold) {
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
      reason: "precompact-auto",
      stage: "blocked"
    });
    appendEvent(dir, {
      at: new Date(now).toISOString(),
      event: "codex-precompact-block",
      agent: "codex",
      session: sessionId,
      fastStreak: times.length,
      tripCount: session.tripCount,
      checkpoint: session.lastCheckpoint
    });
  } else if (!session.tripUntil && !session.warnedAt && times.length >= optionsNow.warnThreshold) {
    session.warnedAt = now;
    session.warnCount = times.length;
    session.warnInjectedAt = 0;
    session.blockedAt = 0;
    session.blockedCount = 0;
    session.blockInjectedAt = 0;
    session.lastCheckpoint = writeCheckpoint(dir, {
      now,
      agent: "codex",
      session: sessionId,
      model: payload.model || "",
      cwd: payload.cwd || "",
      fastStreak: times.length,
      tripCount: session.tripCount,
      reason: "precompact-auto",
      stage: "warning"
    });
    appendEvent(dir, {
      at: new Date(now).toISOString(),
      event: "codex-precompact-warn",
      agent: "codex",
      session: sessionId,
      fastStreak: times.length,
      tripCount: session.tripCount,
      checkpoint: session.lastCheckpoint
    });
    warned = true;
  }

  let blocked = false;
  if (session.tripUntil && now < session.tripUntil && (session.rejects || 0) < optionsNow.maxRejects) {
    session.rejects = (session.rejects || 0) + 1;
    blocked = optionsNow.mode === "enforce";
  }
  if (blocked) {
    session.blockedAt = now;
    session.blockedCount = times.length;
    session.blockInjectedAt = 0;
  }

  saveState(dir, state);
  if (blocked) return { continue: false, stopReason: stopReason(times, optionsNow, session.lastCheckpoint) };
  if (warned) return { continue: true, systemMessage: warningMessage(times, optionsNow, session.lastCheckpoint) };
  return { continue: true };
}

try {
  const input = readFileSync(0, "utf8");
  const payload = JSON.parse(input);
  emit(decide(payload));
} catch (error) {
  // A breaker must never break a session: any failure lets compaction run.
  emit({ continue: true });
}
