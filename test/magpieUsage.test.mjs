import { describe, expect, test } from "bun:test";
import {
  analyzeRefill,
  isCompactionRow,
  isOrdinaryRow,
  tokenTotal
} from "../lib/magpieUsage.mjs";
import { compactionRow, ordinaryRow, refillRows } from "./helpers.mjs";

const SESSION = "session-1";
const T0 = Date.UTC(2026, 0, 1, 12, 0, 0);

describe("magpie usage rows", () => {
  test("adds input, cache read, and cache write; cache fields are not inside input", () => {
    expect(tokenTotal({ in: 12, cache_read: 300, cache_write: 40 })).toBe(352);
    expect(tokenTotal({ in: 0, cache_read: 0, cache_write: 0 })).toBe(0);
  });

  test("recognizes both compaction markers", () => {
    expect(isCompactionRow({ compaction: true })).toBe(true);
    expect(isCompactionRow({ kind: "compact" })).toBe(true);
    expect(isCompactionRow({ kind: "chat" })).toBe(false);
    expect(isCompactionRow({ compaction: true, subagent: "child" })).toBe(false);
    expect(isCompactionRow({ compaction: true, session_role: "sub" })).toBe(false);
  });

  test("filters out non-chat, subagent, and empty rows", () => {
    expect(isOrdinaryRow({ t: new Date(T0).toISOString(), in: 10 })).toBe(true);
    expect(isOrdinaryRow({ t: new Date(T0).toISOString(), in: 10, kind: "guardian" })).toBe(false);
    expect(isOrdinaryRow({ t: new Date(T0).toISOString(), in: 10, session_role: "sub" })).toBe(false);
    expect(isOrdinaryRow({ t: new Date(T0).toISOString(), in: 10, subagent: "child" })).toBe(false);
    expect(isOrdinaryRow({ t: new Date(T0).toISOString(), in: 10, session_role: "unknown" })).toBe(true);
    expect(isOrdinaryRow({ t: new Date(T0).toISOString(), in: 10, session_role: "main" })).toBe(true);
    expect(isOrdinaryRow({ t: new Date(T0).toISOString(), in: 10, cache_read: 20 })).toBe(true);
  });

  test("measures refill from the first request after compaction to the last before the next", () => {
    const rows = refillRows(SESSION, [{ at: T0, post: 10_000, pre: 35_000 }]);
    const result = analyzeRefill(rows, {
      session: SESSION,
      previousAt: T0,
      now: T0 + 60_000,
      minRefillFraction: 0.5,
      minRefillTokens: 20_000,
      windowMinutes: 10
    });

    expect(result.known).toBe(true);
    expect(result.fast).toBe(true);
    expect(result.post).toBe(10_000);
    expect(result.pre).toBe(35_000);
    expect(result.ratio).toBeCloseTo(3.5, 5);
    expect(result.refillTokens).toBe(25_000);
    expect(result.requestsBetween).toBe(2);
    expect(result.minutes).toBeCloseTo(1, 5);
  });

  test("does not count a high ratio when absolute growth is small", () => {
    const rows = refillRows(SESSION, [{ at: T0, post: 5_000, pre: 20_000 }]);
    const result = analyzeRefill(rows, {
      session: SESSION,
      previousAt: T0,
      now: T0 + 60_000,
      minRefillFraction: 0.5,
      minRefillTokens: 20_000,
      windowMinutes: 10
    });

    expect(result.known).toBe(true);
    expect(result.ratio).toBeCloseTo(4, 5);
    expect(result.refillTokens).toBe(15_000);
    expect(result.fast).toBe(false);
  });

  test("does not count a refill below the working-window fraction", () => {
    const rows = refillRows(SESSION, [{ at: T0, post: 30_000, pre: 50_000 }]);
    const result = analyzeRefill(rows, {
      session: SESSION,
      previousAt: T0,
      now: T0 + 60_000,
      minRefillFraction: 0.5,
      minRefillTokens: 20_000,
      windowMinutes: 10
    });

    expect(result.refillTokens).toBe(20_000);
    expect(result.refillFraction).toBeCloseTo(0.4, 5);
    expect(result.fast).toBe(false);
  });

  test("does not count a refill outside the time window", () => {
    const rows = refillRows(SESSION, [{ at: T0, post: 10_000, pre: 35_000 }]);
    const result = analyzeRefill(rows, {
      session: SESSION,
      previousAt: T0,
      now: T0 + 11 * 60_000,
      minRefillFraction: 0.5,
      minRefillTokens: 20_000,
      windowMinutes: 10
    });

    expect(result.minutes).toBeCloseTo(11, 5);
    expect(result.fast).toBe(false);
  });

  test("returns unknown instead of guessing when the baseline is missing", () => {
    const rows = refillRows(SESSION, [{ at: T0, post: 10_000, pre: 35_000 }]);
    const result = analyzeRefill(rows, {
      session: SESSION,
      previousAt: T0 + 10 * 60_000,
      now: T0 + 11 * 60_000,
      minRefillFraction: 0.5,
      minRefillTokens: 20_000,
      windowMinutes: 10
    });

    expect(result.known).toBe(false);
    expect(result.reason).toBe("previous-compaction-not-found");
  });

  test("attributes a fast refill to one oversized request", () => {
    const rows = [
      compactionRow(SESSION, T0),
      ordinaryRow(SESSION, T0 + 10_000, 10_000),
      ordinaryRow(SESSION, T0 + 20_000, 70_000),
      ordinaryRow(SESSION, T0 + 30_000, 71_000),
      compactionRow(SESSION, T0 + 60_000)
    ];
    const result = analyzeRefill(rows, {
      session: SESSION,
      previousAt: T0,
      now: T0 + 60_000,
      minRefillFraction: 0.5,
      minRefillTokens: 20_000,
      windowMinutes: 10
    });

    expect(result.fast).toBe(true);
    expect(result.suspicious).toBe(true);
    expect(result.cause).toBe("oversized-output");
    expect(result.maxStepTokens).toBe(60_000);
    expect(result.dominantStepShare).toBeGreaterThan(0.9);
  });

  test("attributes a fast refill spread over many requests to context churn", () => {
    const rows = [
      compactionRow(SESSION, T0),
      ordinaryRow(SESSION, T0 + 10_000, 10_000),
      ordinaryRow(SESSION, T0 + 20_000, 25_000),
      ordinaryRow(SESSION, T0 + 30_000, 40_000),
      ordinaryRow(SESSION, T0 + 40_000, 55_000),
      ordinaryRow(SESSION, T0 + 50_000, 70_000),
      ordinaryRow(SESSION, T0 + 60_000, 85_000),
      compactionRow(SESSION, T0 + 90_000)
    ];
    const result = analyzeRefill(rows, {
      session: SESSION,
      previousAt: T0,
      now: T0 + 90_000,
      minRefillFraction: 0.5,
      minRefillTokens: 20_000,
      windowMinutes: 10
    });

    expect(result.fast).toBe(true);
    expect(result.cause).toBe("context-churn");
    expect(result.requestsBetween).toBe(6);
    expect(result.dominantStepShare).toBeLessThan(0.25);
  });

  test("catches a previous compaction that freed too little", () => {
    const rows = [
      compactionRow(SESSION, T0),
      ordinaryRow(SESSION, T0 + 10_000, 100_000),
      ordinaryRow(SESSION, T0 + 50_000, 150_000),
      compactionRow(SESSION, T0 + 60_000),
      ordinaryRow(SESSION, T0 + 70_000, 130_000),
      ordinaryRow(SESSION, T0 + 110_000, 155_000),
      compactionRow(SESSION, T0 + 120_000)
    ];
    const result = analyzeRefill(rows, {
      session: SESSION,
      previousAt: T0 + 60_000,
      now: T0 + 120_000,
      minRefillFraction: 0.5,
      minRefillTokens: 20_000,
      minFreedFraction: 0.25,
      maxRequests: 5,
      windowMinutes: 10
    });

    expect(result.previousPre).toBe(150_000);
    expect(result.freedFraction).toBeCloseTo(1 - 130 / 150, 5);
    expect(result.ineffective).toBe(true);
    expect(result.fast).toBe(false);
    expect(result.stalled).toBe(true);
    expect(result.suspicious).toBe(true);
    expect(result.cause).toBe("ineffective-compaction");
  });

  test("does not call a cycle ineffective when the previous compaction freed enough", () => {
    const rows = [
      compactionRow(SESSION, T0),
      ordinaryRow(SESSION, T0 + 10_000, 100_000),
      ordinaryRow(SESSION, T0 + 50_000, 150_000),
      compactionRow(SESSION, T0 + 60_000),
      ordinaryRow(SESSION, T0 + 70_000, 40_000),
      ordinaryRow(SESSION, T0 + 110_000, 60_000),
      compactionRow(SESSION, T0 + 120_000)
    ];
    const result = analyzeRefill(rows, {
      session: SESSION,
      previousAt: T0 + 60_000,
      now: T0 + 120_000,
      minRefillFraction: 0.5,
      minRefillTokens: 20_000,
      minFreedFraction: 0.25,
      maxRequests: 5,
      windowMinutes: 10
    });

    expect(result.freedFraction).toBeCloseTo(1 - 40 / 150, 5);
    expect(result.ineffective).toBe(false);
    expect(result.fast).toBe(false);
    expect(result.suspicious).toBe(false);
  });
});
