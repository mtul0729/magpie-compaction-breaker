import { createHash } from "node:crypto";
import { addAdvisory, compactionItemFingerprint, detectCompaction, MARKER } from "./lib/detect.mjs";
import {
  appendEvent,
  loadState,
  pruneState,
  resolveDataDir,
  saveState,
  sessionKey,
  writeCheckpoint
} from "./lib/store.mjs";

export const DEFAULTS = {
  mode: "enforce",
  threshold: 3,
  minSecondsBetween: 120,
  fastWindowMinutes: 10,
  minNormalTurns: 1,
  cooldownMinutes: 30,
  maxRejects: 1,
  rejectStatus: 409,
  captureQuery: false,
  detectCompactionItems: true,
  patterns: []
};

function optionsFrom(ctx) {
  const given = ctx && ctx.options && typeof ctx.options === "object" ? ctx.options : {};
  const options = { ...DEFAULTS, ...given };
  options.threshold = Math.max(2, Number(options.threshold) || DEFAULTS.threshold);
  options.minSecondsBetween = Math.max(0, Number(options.minSecondsBetween) || 0);
  options.fastWindowMinutes = Math.max(1, Number(options.fastWindowMinutes) || DEFAULTS.fastWindowMinutes);
  options.minNormalTurns = Math.max(0, Number(options.minNormalTurns) || 0);
  options.cooldownMinutes = Math.max(0, Number(options.cooldownMinutes) || 0);
  options.maxRejects = Math.max(0, Number(options.maxRejects) || 0);
  options.rejectStatus = Number(options.rejectStatus) || DEFAULTS.rejectStatus;
  return options;
}

function queryHash(query) {
  if (!query || typeof query !== "string") return "";
  return createHash("sha256").update(query).digest("hex").slice(0, 16);
}

function isTitleRequest(ctx) {
  const path = String((ctx && ctx.path) || "");
  if (/\/title\b|generate[-_]?title|conversation[-_]?title/i.test(path)) return true;
  const query = ctx && typeof ctx.query === "string" ? ctx.query.trim() : "";
  return /^(generate|create|write)\s+(a\s+)?(short\s+)?title\b/i.test(query);
}

function isCountableTurn(ctx, options) {
  if (!ctx || isTitleRequest(ctx)) return false;
  if (!ctx.query || typeof ctx.query !== "string") return false;
  const agent = ctx.caller?.agent || ctx.agent || "";
  if (Array.isArray(options.ignoreAgents) && options.ignoreAgents.includes(agent)) return false;
  return true;
}

function noteFor(session, options, checkpoint) {
  const parts = [
    "[compaction-breaker] This session has compacted too many times in a row too quickly.",
    `Fast compactions in a row: ${session.fastStreak}. Trips this session: ${session.tripCount}.`
  ];
  if (checkpoint) parts.push(`A checkpoint stub was written to ${checkpoint}.`);
  parts.push(
    "Stop starting new work now. Fill in the checkpoint with the current goal, what is verified, what is ruled out, the next concrete step, and the files or ranges that must not be re-read. Then report to the user and wait."
  );
  return parts.join(" ");
}

function agentOf(ctx) {
  return (ctx && (ctx.caller?.agent || ctx.agent)) || "unknown";
}

function liveSession(state, key, now) {
  const existing = state.sessions[key];
  if (existing && typeof existing === "object") return existing;
  return {
    createdAt: now,
    lastSeenAt: now,
    lastCompactionAt: 0,
    lastCompactionReason: "",
    fastStreak: 0,
    normalTurnsSinceCompaction: 0,
    lastQueryHash: "",
    lastCompactionItem: "",
    tripUntil: 0,
    tripCount: 0,
    compactionsSeen: 0,
    suppressed: false,
    lastCheckpoint: ""
  };
}

function noteCompaction(session, now, options, reason) {
  const elapsed = session.lastCompactionAt ? now - session.lastCompactionAt : Number.POSITIVE_INFINITY;
  const fast =
    session.lastCompactionAt > 0 &&
    (elapsed < options.minSecondsBetween * 1000 ||
      (session.normalTurnsSinceCompaction < options.minNormalTurns &&
        elapsed < options.fastWindowMinutes * 60 * 1000));
  session.fastStreak = fast ? session.fastStreak + 1 : 1;
  session.lastCompactionAt = now;
  session.lastCompactionReason = reason;
  session.normalTurnsSinceCompaction = 0;
}

export function processRequest(body, ctx = {}, now = Date.now(), options = optionsFrom(ctx)) {
  if (Array.isArray(options.ignoreAgents) && options.ignoreAgents.includes(agentOf(ctx))) {
    return { session: null, detection: { compact: false, reason: "ignored" }, dir: "", tripped: false };
  }
  const dir = resolveDataDir(options);
  const state = loadState(dir);
  pruneState(state, now);

  const key = sessionKey(ctx);
  const session = liveSession(state, key, now);
  state.sessions[key] = session;
  session.lastSeenAt = now;

  const detection = detectCompaction(body, ctx, options);
  let changed = false;
  let trippedNow = false;
  let compactedNow = false;
  let reason = detection.reason;

  if (detection.compact) {
    noteCompaction(session, now, options, reason);
    compactedNow = true;
    changed = true;
  } else if (options.detectCompactionItems !== false) {
    const fingerprint = compactionItemFingerprint(body);
    if (fingerprint) {
      const hash = queryHash(fingerprint);
      if (!session.lastCompactionItem) {
        // First sight in this session: remember it, but do not count a
        // compaction that may have happened before the plugin was on.
        session.lastCompactionItem = hash;
        changed = true;
      } else if (hash !== session.lastCompactionItem) {
        session.lastCompactionItem = hash;
        reason = "compaction-item";
        noteCompaction(session, now, options, reason);
        compactedNow = true;
        changed = true;
      }
    }
  }

  if (compactedNow) {
    session.lastQueryHash = queryHash(ctx.query);
    if (session.fastStreak >= options.threshold && (!session.tripUntil || now >= session.tripUntil)) {
      session.tripUntil = now + options.cooldownMinutes * 60 * 1000;
      session.tripCount += 1;
      session.compactionsSeen = 0;
      session.suppressed = false;
      session.lastCheckpoint = writeCheckpoint(dir, {
        now,
        agent: agentOf(ctx),
        session: key,
        model: ctx.model || body?.model || "",
        cwd: ctx.cwd || "",
        fastStreak: session.fastStreak,
        tripCount: session.tripCount,
        reason,
        stage: "blocked",
        captureQuery: options.captureQuery,
        query: ctx.query || ""
      });
      trippedNow = true;
      appendEvent(dir, {
        at: new Date(now).toISOString(),
        event: "trip",
        agent: agentOf(ctx),
        session: key,
        fastStreak: session.fastStreak,
        tripCount: session.tripCount,
        checkpoint: session.lastCheckpoint
      });
    }
  } else if (isCountableTurn(ctx, options)) {
    const hash = queryHash(ctx.query);
    if (hash && hash !== session.lastQueryHash) {
      session.lastQueryHash = hash;
      session.normalTurnsSinceCompaction += 1;
      changed = true;
    }
  }

  if (session.tripUntil && now >= session.tripUntil) {
    session.tripUntil = 0;
    session.compactionsSeen = 0;
    session.suppressed = false;
    session.fastStreak = 0;
    changed = true;
  } else if (session.tripUntil && detection.compact) {
    session.compactionsSeen += 1;
    if (session.compactionsSeen > options.maxRejects) session.suppressed = true;
    changed = true;
  }

  if (session.tripUntil && now < session.tripUntil && options.mode !== "observe") {
    // Only a compaction request may carry the marker: the middleware rejects
    // any request that has it, and a normal turn must never be rejected.
    const marked = options.mode === "enforce" && !session.suppressed && detection.compact;
    addAdvisory(
      body,
      noteFor(session, options, session.lastCheckpoint),
      marked ? MARKER : "",
      ctx.protocol || ""
    );
  }

  if (changed) saveState(dir, state);
  if (trippedNow) {
    console.log(
      `compaction-breaker: tripped session=${key} agent=${agentOf(ctx)} fastStreak=${session.fastStreak} checkpoint=${session.lastCheckpoint}`
    );
  }
  return { session, detection, dir, tripped: trippedNow };
}

export async function onRequest(body, ctx) {
  try {
    const options = optionsFrom(ctx);
    if (options.mode === "off") return undefined;
    processRequest(body, ctx, Date.now(), options);
    return body;
  } catch (error) {
    console.log("compaction-breaker: fail-open:", error && error.message);
    return undefined;
  }
}
