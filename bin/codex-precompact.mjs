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
import { analyzeRefill, fetchUsageRows } from "../lib/magpieUsage.mjs";
import { pluginVersion } from "../lib/version.mjs";

const DEFAULTS = {
  mode: "enforce",
  warnThreshold: 1,
  blockThreshold: 2,
  frequencyThreshold: 3,
  windowMinutes: 10,
  warnGraceMinutes: 10,
  cooldownMinutes: 30,
  maxRejects: 1,
  refillFraction: 0.5,
  minRefillTokens: 20_000,
  minFreedFraction: 0.25,
  maxRequests: 5
};

function numberFromEnv(name, fallback, min) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, value);
}

function options() {
  const warnThreshold = Math.max(1, numberFromEnv("COMPACTION_BREAKER_WARN_THRESHOLD", DEFAULTS.warnThreshold, 1));
  const blockThreshold = Math.max(
    warnThreshold + 1,
    numberFromEnv("COMPACTION_BREAKER_BLOCK_THRESHOLD", DEFAULTS.blockThreshold, 2)
  );
  const legacyRatio = numberFromEnv("COMPACTION_BREAKER_REFILL_RATIO", 0, 1);
  const fractionFromEnv =
    process.env.COMPACTION_BREAKER_MIN_REFILL_FRACTION !== undefined &&
    process.env.COMPACTION_BREAKER_MIN_REFILL_FRACTION !== ""
      ? numberFromEnv(
          "COMPACTION_BREAKER_MIN_REFILL_FRACTION",
          DEFAULTS.refillFraction,
          0
        )
      : legacyRatio > 0
        ? 1 - 1 / legacyRatio
        : DEFAULTS.refillFraction;
  return {
    mode: String(process.env.COMPACTION_BREAKER_CODEX_MODE || DEFAULTS.mode).toLowerCase(),
    warnThreshold,
    blockThreshold,
    frequencyThreshold: numberFromEnv(
      "COMPACTION_BREAKER_FREQUENCY_THRESHOLD",
      DEFAULTS.frequencyThreshold,
      2
    ),
    windowMinutes: numberFromEnv("COMPACTION_BREAKER_WINDOW_MINUTES", DEFAULTS.windowMinutes, 1),
    warnGraceMinutes: numberFromEnv("COMPACTION_BREAKER_WARN_GRACE_MINUTES", DEFAULTS.warnGraceMinutes, 0),
    cooldownMinutes: numberFromEnv("COMPACTION_BREAKER_COOLDOWN_MINUTES", DEFAULTS.cooldownMinutes, 0),
    maxRejects: numberFromEnv("COMPACTION_BREAKER_MAX_REJECTS", DEFAULTS.maxRejects, 0),
    refillFraction: Math.min(1, Math.max(0, fractionFromEnv)),
    minRefillTokens: numberFromEnv(
      "COMPACTION_BREAKER_MIN_REFILL_TOKENS",
      DEFAULTS.minRefillTokens,
      0
    ),
    minFreedFraction: Math.min(
      1,
      Math.max(
        0,
        numberFromEnv(
          "COMPACTION_BREAKER_MIN_FREED_FRACTION",
          DEFAULTS.minFreedFraction,
          0
        )
      )
    ),
    maxRequests: numberFromEnv(
      "COMPACTION_BREAKER_MAX_REQUESTS_BETWEEN",
      DEFAULTS.maxRequests,
      1
    ),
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
    existing.pluginVersion = pluginVersion();
    if (!Number.isFinite(existing.warnedAt)) existing.warnedAt = 0;
    if (!Number.isFinite(existing.warnCount)) existing.warnCount = 0;
    if (!Number.isFinite(existing.warnInjectedAt)) existing.warnInjectedAt = 0;
    if (!Number.isFinite(existing.blockedAt)) existing.blockedAt = 0;
    if (!Number.isFinite(existing.blockedCount)) existing.blockedCount = 0;
    if (!Number.isFinite(existing.blockInjectedAt)) existing.blockInjectedAt = 0;
    if (!Number.isFinite(existing.churnStreak)) {
      existing.churnStreak = Number.isFinite(existing.fastRefills) ? existing.fastRefills : 0;
    }
    if (!Number.isFinite(existing.lastRefillFraction)) existing.lastRefillFraction = 0;
    if (!Number.isFinite(existing.lastFreedFraction)) existing.lastFreedFraction = -1;
    if (!Number.isFinite(existing.lastRequestsBetween)) existing.lastRequestsBetween = 0;
    if (!Number.isFinite(existing.lastMaxStepTokens)) existing.lastMaxStepTokens = 0;
    if (!Number.isFinite(existing.lastDominantShare)) existing.lastDominantShare = 0;
    if (typeof existing.lastCause !== "string") existing.lastCause = "";
    if (!Number.isFinite(existing.lastRefillRatio)) existing.lastRefillRatio = 0;
    if (!Number.isFinite(existing.lastRefillMinutes)) existing.lastRefillMinutes = 0;
    if (!Number.isFinite(existing.lastRefillPre)) existing.lastRefillPre = 0;
    if (!Number.isFinite(existing.lastRefillPost)) existing.lastRefillPost = 0;
    if (!Number.isFinite(existing.lastRefillTokens)) existing.lastRefillTokens = 0;
    if (!Number.isFinite(existing.warnAutoCompactions)) existing.warnAutoCompactions = 0;
    if (!Number.isFinite(existing.blockedAutoCompactions)) existing.blockedAutoCompactions = 0;
    if (!Array.isArray(existing.attemptTimes)) {
      existing.attemptTimes = Array.isArray(existing.compactionTimes)
        ? [...existing.compactionTimes]
        : [];
    }
    return existing;
  }
  return {
    createdAt: now,
    lastSeenAt: now,
    pluginVersion: pluginVersion(),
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
    lastCheckpoint: "",
    churnStreak: 0,
    attemptTimes: [],
    lastRefillFraction: 0,
    lastFreedFraction: -1,
    lastRequestsBetween: 0,
    lastMaxStepTokens: 0,
    lastDominantShare: 0,
    lastCause: "",
    lastRefillRatio: 0,
    lastRefillMinutes: 0,
    lastRefillPre: 0,
    lastRefillPost: 0,
    lastRefillTokens: 0,
    warnAutoCompactions: 0,
    blockedAutoCompactions: 0,
    lastUsageReason: ""
  };
}

function ratioText(value) {
  return Number.isFinite(value) && value > 0 ? `${value.toFixed(1)}x` : "unknown";
}

function minutesText(value) {
  return Number.isFinite(value) ? `${value.toFixed(1)}` : "unknown";
}

function tokensText(value) {
  return Number.isFinite(value) && value > 0 ? `+${Math.round(value).toLocaleString("en-US")}` : "unknown";
}

function percentText(value) {
  return Number.isFinite(value) && value >= 0 ? `${Math.round(value * 100)}%` : "unknown";
}

function causeAdvice(session) {
  if (session.lastCause === "ineffective-compaction" && session.lastFreedFraction >= 0) {
    return `The previous compaction freed only ${percentText(session.lastFreedFraction)} of the context. Another compaction cannot buy much room; write the checkpoint and hand off to a fresh session instead of continuing.`;
  }
  if (session.lastCause === "oversized-output") {
    return `Most of the refill came from one request (${tokensText(session.lastMaxStepTokens)}, ${percentText(session.lastDominantShare)} of it). Stop reading whole files; use rg -n -C and cap each command at 200 lines.`;
  }
  if (session.lastCause === "context-churn") {
    return `The refill came from ${session.lastRequestsBetween} requests. Stop re-deriving state; use the checkpoint and a narrower search instead.`;
  }
  return "Stop re-reading whole files and reduce large command output.";
}

function warningMessage(session, options, checkpoint) {
  const next = options.mode === "enforce"
    ? "it will be stopped"
    : "it would be stopped in enforce mode; this mode only records it";
  return [
    `compaction-breaker: low-yield compaction (cause=${session.lastCause || "unknown"}). Context was rebuilt to ${ratioText(session.lastRefillRatio)} its post-compaction size (${percentText(session.lastRefillFraction)} of the working window, ${tokensText(session.lastRefillTokens)} tokens) in ${minutesText(session.lastRefillMinutes)} minutes across ${session.lastRequestsBetween} request(s). The previous compaction freed ${percentText(session.lastFreedFraction)} of the context (${session.churnStreak} low-yield compaction(s) in a row).`,
    "This is a warning, not a block.",
    `A checkpoint was written to ${checkpoint}.`,
    causeAdvice(session),
    `This compaction is allowed. If low-yield compactions reach ${options.blockThreshold} in a row and at least ${options.frequencyThreshold} automatic compactions fall in the ${options.windowMinutes}-minute window, ${next}.`,
    "Converge now: fill in the checkpoint in the user's language, stop re-reading whole files, and reduce large command output."
  ].join(" ");
}

function stopReason(session, options, checkpoint) {
  const afterBlock =
    options.maxRejects <= 1
      ? "This was the only rejection for the current cooldown; the next automatic compaction will be allowed. Manual /compact is never blocked."
      : `At most ${options.maxRejects} automatic compactions are rejected per ${options.cooldownMinutes}-minute cooldown; manual /compact is never blocked.`;
  return [
    `compaction-breaker: low-yield compaction again (cause=${session.lastCause || "unknown"}). Context was rebuilt to ${ratioText(session.lastRefillRatio)} its post-compaction size (${percentText(session.lastRefillFraction)} of the working window, ${tokensText(session.lastRefillTokens)} tokens) within ${minutesText(session.lastRefillMinutes)} minutes.`,
    `This is automatic compaction ${session.blockedAutoCompactions} in the ${options.windowMinutes}-minute window, with ${session.churnStreak} consecutive low-yield compaction(s).`,
    `A warning was already issued at ${options.warnThreshold} low-yield compaction(s); blocking requires ${options.blockThreshold} consecutive low-yield cycles and at least ${options.frequencyThreshold} automatic compactions in the window.`,
    causeAdvice(session),
    `A checkpoint was written to ${checkpoint}.`,
    "Fill it in in the user's language (current goal, verified work, ruled-out directions, next step, files not to re-read), then resume.",
    afterBlock
  ].join(" ");
}

function blockMessage(session, options, checkpoint) {
  const afterBlock =
    options.maxRejects <= 1
      ? "The next automatic compaction will be allowed. Manual /compact is never blocked."
      : `Up to ${options.maxRejects} automatic compactions are rejected per ${options.cooldownMinutes}-minute cooldown. Manual /compact is never blocked.`;
  return [
    `compaction-breaker blocked this automatic compaction (cause=${session.lastCause || "unknown"}, ${session.churnStreak} consecutive low-yield compaction(s)).`,
    `Checkpoint: ${checkpoint}.`,
    afterBlock
  ].join(" ");
}

function allowedAfterTripMessage(session, checkpoint) {
  return [
    `compaction-breaker: still in a low-yield compaction loop (cause=${session.lastCause || "unknown"}, ${session.churnStreak} in a row, latest refill ${ratioText(session.lastRefillRatio)}).`,
    "This compaction is allowed because the cooldown already used its rejection.",
    `Checkpoint: ${checkpoint}.`,
    "Fill it in, stop re-reading whole files, and cap command output."
  ].join(" ");
}

async function decide(payload) {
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
    session.allowReminderAt = 0;
    session.allowReminderInjectedAt = 0;
    session.churnStreak = 0;
  }

  const graceMs = optionsNow.warnGraceMinutes * 60 * 1000;
  if (session.warnedAt && now - session.warnedAt > graceMs) {
    session.warnedAt = 0;
    session.warnCount = 0;
    session.warnInjectedAt = 0;
    session.blockedAt = 0;
    session.blockedCount = 0;
    session.blockInjectedAt = 0;
    session.churnStreak = 0;
  }

  const windowMs = optionsNow.windowMinutes * 60 * 1000;
  const attemptTimes = (Array.isArray(session.attemptTimes) ? session.attemptTimes : []).filter(
    (at) => Number.isFinite(at) && at > now - windowMs
  );
  const compactionTimes = (
    Array.isArray(session.compactionTimes) ? session.compactionTimes : []
  ).filter((at) => Number.isFinite(at) && at > now - windowMs);
  const previousAt = compactionTimes.length ? compactionTimes[compactionTimes.length - 1] : 0;
  attemptTimes.push(now);
  session.attemptTimes = attemptTimes;
  session.compactionTimes = compactionTimes;

  let refill = { known: false, reason: previousAt ? "usage-not-read" : "no-previous-compaction" };
  if (previousAt) {
    const usage = await fetchUsageRows(sessionId, {
      baseUrl: process.env.COMPACTION_BREAKER_MAGPIE_URL || undefined,
      timeoutMs: process.env.COMPACTION_BREAKER_USAGE_TIMEOUT_MS || undefined
    });
    refill = usage.ok
      ? analyzeRefill(usage.rows, {
          session: sessionId,
          previousAt,
          now,
          minRefillFraction: optionsNow.refillFraction,
          minRefillTokens: optionsNow.minRefillTokens,
          minFreedFraction: optionsNow.minFreedFraction,
          maxRequests: optionsNow.maxRequests,
          windowMinutes: optionsNow.windowMinutes
        })
      : { known: false, reason: usage.reason };
  }

  session.lastUsageReason = refill.known ? "" : refill.reason || "unknown";
  if (refill.known) {
    session.lastRefillRatio = refill.ratio;
    session.lastRefillMinutes = refill.minutes;
    session.lastRefillPre = refill.pre;
    session.lastRefillPost = refill.post;
    session.lastRefillTokens = refill.refillTokens;
    session.lastRefillFraction = refill.refillFraction;
    session.lastFreedFraction = refill.freedFraction === null ? -1 : refill.freedFraction;
    session.lastRequestsBetween = refill.requestsBetween;
    session.lastMaxStepTokens = refill.maxStepTokens;
    session.lastDominantShare = refill.dominantStepShare;
    session.lastCause = refill.cause;
    if (refill.suspicious) {
      session.churnStreak = (session.churnStreak || 0) + 1;
    } else {
      session.churnStreak = 0;
      session.warnedAt = 0;
      session.warnCount = 0;
      session.warnInjectedAt = 0;
      session.allowReminderAt = 0;
      session.allowReminderInjectedAt = 0;
      // Keep blockedAt/blockInjectedAt until the block note is delivered or the
      // cooldown expires; a productive compaction must not erase the abort reason.
    }
  }

  let warned = false;

  const enforce = optionsNow.mode === "enforce";
  const frequencyHigh = attemptTimes.length >= optionsNow.frequencyThreshold;
  if (
    enforce &&
    !session.tripUntil &&
    refill.suspicious === true &&
    session.warnedAt &&
    session.churnStreak >= optionsNow.blockThreshold &&
    frequencyHigh
  ) {
    session.tripUntil = now + optionsNow.cooldownMinutes * 60 * 1000;
    session.tripCount = (session.tripCount || 0) + 1;
    session.rejects = 0;
    session.blockedAutoCompactions = attemptTimes.length;
    session.lastCheckpoint = writeCheckpoint(dir, {
      now,
      agent: "codex",
      session: sessionId,
      model: payload.model || "",
      cwd: payload.cwd || "",
      churnStreak: session.churnStreak,
      cause: session.lastCause,
      autoCompactions: attemptTimes.length,
      refillRatio: session.lastRefillRatio,
      refillFraction: session.lastRefillFraction,
      freedFraction: session.lastFreedFraction,
      refillMinutes: session.lastRefillMinutes,
      refillPre: session.lastRefillPre,
      refillPost: session.lastRefillPost,
      refillTokens: session.lastRefillTokens,
      requestsBetween: session.lastRequestsBetween,
      maxStepTokens: session.lastMaxStepTokens,
      dominantShare: session.lastDominantShare,
      usageReason: session.lastUsageReason,
      tripCount: session.tripCount,
      reason: "precompact-auto-low-yield",
      stage: "blocked"
    });
    appendEvent(dir, {
      at: new Date(now).toISOString(),
      event: "codex-precompact-block",
      agent: "codex",
      session: sessionId,
      churnStreak: session.churnStreak,
      cause: session.lastCause,
      refillRatio: session.lastRefillRatio,
      refillFraction: session.lastRefillFraction,
      freedFraction: session.lastFreedFraction,
      refillMinutes: session.lastRefillMinutes,
      refillPre: session.lastRefillPre,
      refillPost: session.lastRefillPost,
      refillTokens: session.lastRefillTokens,
      requestsBetween: session.lastRequestsBetween,
      maxStepTokens: session.lastMaxStepTokens,
      tripCount: session.tripCount,
      checkpoint: session.lastCheckpoint
    });
  } else if (
    !session.tripUntil &&
    refill.suspicious === true &&
    !session.warnedAt &&
    session.churnStreak >= optionsNow.warnThreshold
  ) {
    session.warnedAt = now;
    session.warnCount = session.churnStreak;
    session.warnAutoCompactions = attemptTimes.length;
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
      churnStreak: session.churnStreak,
      cause: session.lastCause,
      autoCompactions: attemptTimes.length,
      refillRatio: session.lastRefillRatio,
      refillFraction: session.lastRefillFraction,
      freedFraction: session.lastFreedFraction,
      refillMinutes: session.lastRefillMinutes,
      refillPre: session.lastRefillPre,
      refillPost: session.lastRefillPost,
      refillTokens: session.lastRefillTokens,
      requestsBetween: session.lastRequestsBetween,
      maxStepTokens: session.lastMaxStepTokens,
      dominantShare: session.lastDominantShare,
      usageReason: session.lastUsageReason,
      tripCount: session.tripCount,
      reason: "precompact-auto-low-yield",
      stage: "warning"
    });
    appendEvent(dir, {
      at: new Date(now).toISOString(),
      event: "codex-precompact-warn",
      agent: "codex",
      session: sessionId,
      churnStreak: session.churnStreak,
      cause: session.lastCause,
      refillRatio: session.lastRefillRatio,
      refillFraction: session.lastRefillFraction,
      freedFraction: session.lastFreedFraction,
      refillMinutes: session.lastRefillMinutes,
      refillPre: session.lastRefillPre,
      refillPost: session.lastRefillPost,
      refillTokens: session.lastRefillTokens,
      requestsBetween: session.lastRequestsBetween,
      maxStepTokens: session.lastMaxStepTokens,
      tripCount: session.tripCount,
      checkpoint: session.lastCheckpoint
    });
    warned = true;
  }

  let blocked = false;
  let allowedAfterTrip = false;
  if (session.tripUntil && now < session.tripUntil) {
    if ((session.rejects || 0) < optionsNow.maxRejects) {
      session.rejects = (session.rejects || 0) + 1;
      blocked = optionsNow.mode === "enforce";
    } else if (refill.suspicious === true) {
      allowedAfterTrip = true;
    }
  }
  if (blocked) {
    session.blockedAt = now;
    session.blockedCount = session.churnStreak;
    session.blockInjectedAt = 0;
  } else {
    session.compactionTimes = [...session.compactionTimes, now];
    if (allowedAfterTrip) {
      session.allowReminderAt = now;
      session.allowReminderInjectedAt = 0;
    }
  }

  saveState(dir, state);
  if (allowedAfterTrip) {
    appendEvent(dir, {
      at: new Date(now).toISOString(),
      event: "codex-precompact-low-yield",
      stage: "allowed-after-trip",
      agent: "codex",
      session: sessionId,
      churnStreak: session.churnStreak,
      cause: session.lastCause,
      refillRatio: session.lastRefillRatio,
      refillFraction: session.lastRefillFraction,
      freedFraction: session.lastFreedFraction,
      refillMinutes: session.lastRefillMinutes,
      refillTokens: session.lastRefillTokens,
      requestsBetween: session.lastRequestsBetween,
      maxStepTokens: session.lastMaxStepTokens,
      tripCount: session.tripCount,
      rejects: session.rejects,
      checkpoint: session.lastCheckpoint
    });
  }
  if (blocked) {
    return {
      continue: false,
      stopReason: stopReason(session, optionsNow, session.lastCheckpoint),
      systemMessage: blockMessage(session, optionsNow, session.lastCheckpoint)
    };
  }
  if (warned) return { continue: true, systemMessage: warningMessage(session, optionsNow, session.lastCheckpoint) };
  if (allowedAfterTrip) {
    return { continue: true, systemMessage: allowedAfterTripMessage(session, session.lastCheckpoint) };
  }
  return { continue: true };
}

try {
  const input = readFileSync(0, "utf8");
  const payload = JSON.parse(input);
  emit(await decide(payload));
} catch (error) {
  // A breaker must never break a session: any failure lets compaction run.
  emit({ continue: true });
}
