import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { pluginVersion } from "../lib/version.mjs";
import { readEvents } from "../lib/store.mjs";
import { compactionRow, ordinaryRow, refillRows, runHook, startUsageServer } from "./helpers.mjs";

const script = fileURLToPath(new URL("../bin/codex-precompact.mjs", import.meta.url));
const SESSION = "session-1";
const T0 = Date.UTC(2026, 0, 1, 12, 0, 0);

function event(session = SESSION, trigger = "auto", extra = {}) {
  return {
    session_id: session,
    turn_id: "turn-1",
    transcript_path: "/tmp/transcript.jsonl",
    cwd: "/tmp/project",
    hook_event_name: "PreCompact",
    model: "test/model",
    trigger,
    ...extra
  };
}

function stateOf(configDir) {
  return JSON.parse(readFileSync(join(configDir, "magpie", "compaction-breaker", "state.json"), "utf8"));
}

function checkpointOf(configDir) {
  return stateOf(configDir).sessions[`precompact:${SESSION}`].lastCheckpoint;
}

async function withUsage(rows, callback) {
  const server = startUsageServer(rows);
  try {
    return await callback(server.url);
  } finally {
    server.stop();
  }
}

describe("Codex PreCompact hook", () => {
  test("warns on the first fast refill and stops the next one when compactions are frequent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "precompact-"));
    const rows = refillRows(SESSION, [
      { at: T0 },
      { at: T0 + 60_000 },
      { at: T0 + 120_000 }
    ]);

    await withUsage(rows, async (url) => {
      const env = { COMPACTION_BREAKER_MAGPIE_URL: url };

      expect((await runHook(script, dir, T0, event(), env)).continue).toBe(true);

      const second = await runHook(script, dir, T0 + 60_000, event(), env);
      expect(second.continue).toBe(true);
      expect(second.systemMessage).toContain("warning");
      expect(second.systemMessage).toContain("3.5x");
      expect(second.systemMessage).toContain("+25,000");
      expect(existsSync(checkpointOf(dir))).toBe(true);
      expect(readFileSync(checkpointOf(dir), "utf8")).toContain("Compaction breaker warning");
      expect(readFileSync(checkpointOf(dir), "utf8")).toContain(
        `plugin version: ${pluginVersion()}`
      );
      expect(readFileSync(checkpointOf(dir), "utf8")).toContain("Add one line before continuing");
      expect(readFileSync(checkpointOf(dir), "utf8")).not.toContain("1. Current goal");
      expect(stateOf(dir).sessions[`precompact:${SESSION}`].pluginVersion).toBe(pluginVersion());

      const third = await runHook(script, dir, T0 + 120_000, event(), env);
      expect(third.continue).toBe(false);
      expect(third.stopReason).toContain("compaction-breaker");
      expect(third.stopReason).toContain("automatic compaction 3");
      expect(third.stopReason).toContain("the next automatic compaction will be allowed");
      expect(third.stopReason).not.toContain("after the cooldown");
      expect(third.systemMessage).toContain("blocked this automatic compaction");
      expect(third.systemMessage).toContain(checkpointOf(dir));
      expect(readFileSync(checkpointOf(dir), "utf8")).toContain("Compaction breaker blocked");
      expect(readFileSync(checkpointOf(dir), "utf8")).toContain("1. Current goal");

      // maxRejects=1: the next compaction in the cooldown window is allowed.
      const allowedResult = await runHook(script, dir, T0 + 180_000, event(), env);
      expect(allowedResult.continue).toBe(true);
      expect(allowedResult.systemMessage).toContain("low-yield compaction loop");
      expect(allowedResult.systemMessage).toContain(checkpointOf(dir));
      const allowed = readEvents(join(dir, "magpie", "compaction-breaker"))
        .findLast((row) => row.event === "codex-precompact-low-yield");
      expect(allowed.stage).toBe("allowed-after-trip");
      expect(allowed.checkpoint).toBe(checkpointOf(dir));
    });
  });

  test("requires both the second fast refill and the frequency signal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "precompact-"));
    const rows = refillRows(SESSION, [
      { at: T0 },
      { at: T0 + 60_000 },
      { at: T0 + 120_000 },
      { at: T0 + 180_000 }
    ]);

    await withUsage(rows, async (url) => {
      const env = {
        COMPACTION_BREAKER_MAGPIE_URL: url,
        COMPACTION_BREAKER_FREQUENCY_THRESHOLD: "4"
      };

      await runHook(script, dir, T0, event(), env);
      expect((await runHook(script, dir, T0 + 60_000, event(), env)).systemMessage).toContain("warning");

      const third = await runHook(script, dir, T0 + 120_000, event(), env);
      expect(third.continue).toBe(true);
      expect(third.stopReason).toBeUndefined();

      const fourth = await runHook(script, dir, T0 + 180_000, event(), env);
      expect(fourth.continue).toBe(false);
      expect(fourth.stopReason).toContain("automatic compaction 4");
    });
  });

  test("does not treat a blocked attempt as the baseline for the next cycle", async () => {
    const dir = mkdtempSync(join(tmpdir(), "precompact-"));
    const rows = [
      compactionRow(SESSION, T0),
      ordinaryRow(SESSION, T0 + 10_000, 10_000),
      ordinaryRow(SESSION, T0 + 50_000, 90_000),
      compactionRow(SESSION, T0 + 60_000),
      ordinaryRow(SESSION, T0 + 70_000, 10_000),
      ordinaryRow(SESSION, T0 + 110_000, 90_000),
      // The attempt at T0+180_000 is blocked, so it has no compaction row.
      ordinaryRow(SESSION, T0 + 190_000, 10_000),
      ordinaryRow(SESSION, T0 + 230_000, 90_000)
    ];

    await withUsage(rows, async (url) => {
      const env = { COMPACTION_BREAKER_MAGPIE_URL: url };
      await runHook(script, dir, T0, event(), env);
      expect((await runHook(script, dir, T0 + 60_000, event(), env)).systemMessage).toContain(
        "warning"
      );

      const blocked = await runHook(script, dir, T0 + 180_000, event(), env);
      expect(blocked.continue).toBe(false);
      expect(stateOf(dir).sessions[`precompact:${SESSION}`].compactionTimes).toHaveLength(2);

      const resumed = await runHook(script, dir, T0 + 240_000, event(), env);
      expect(resumed.continue).toBe(true);
      const session = stateOf(dir).sessions[`precompact:${SESSION}`];
      expect(session.lastUsageReason).toBe("");
      expect(session.lastRefillMinutes).toBeCloseTo(3, 5);
      expect(session.lastRefillPre).toBe(90_000);
      expect(session.churnStreak).toBe(3);
      expect(session.compactionTimes).toHaveLength(3);
      expect(session.attemptTimes).toHaveLength(4);
    });
  });

  test("does not warn for a high ratio when the absolute refill is small", async () => {
    const dir = mkdtempSync(join(tmpdir(), "precompact-"));
    const rows = refillRows(SESSION, [
      { at: T0, post: 5_000, pre: 20_000 },
      { at: T0 + 60_000, post: 5_000, pre: 20_000 },
      { at: T0 + 120_000, post: 5_000, pre: 20_000 }
    ]);

    await withUsage(rows, async (url) => {
      const env = { COMPACTION_BREAKER_MAGPIE_URL: url };
      for (const now of [T0, T0 + 60_000, T0 + 120_000]) {
        expect((await runHook(script, dir, now, event(), env)).continue).toBe(true);
      }
      expect(checkpointOf(dir)).toBe("");
    });
  });

  test("names an ineffective previous compaction instead of blaming a big read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "precompact-"));
    const rows = [
      compactionRow(SESSION, T0),
      ordinaryRow(SESSION, T0 + 10_000, 100_000),
      ordinaryRow(SESSION, T0 + 50_000, 150_000),
      compactionRow(SESSION, T0 + 60_000),
      ordinaryRow(SESSION, T0 + 70_000, 130_000),
      ordinaryRow(SESSION, T0 + 110_000, 155_000)
    ];

    await withUsage(rows, async (url) => {
      const env = { COMPACTION_BREAKER_MAGPIE_URL: url };
      await runHook(script, dir, T0, event(), env);
      expect((await runHook(script, dir, T0 + 60_000, event(), env)).continue).toBe(true);

      const third = await runHook(script, dir, T0 + 120_000, event(), env);
      expect(third.continue).toBe(true);
      expect(third.systemMessage).toContain("low-yield compaction");
      expect(third.systemMessage).toContain("freed only 13%");
      expect(third.systemMessage).toContain("fresh session");
      expect(third.systemMessage).toContain("ineffective-compaction");
    });
  });

  test("does not block a single oversized read followed by productive cycles", async () => {
    const dir = mkdtempSync(join(tmpdir(), "precompact-"));
    const rows = [
      compactionRow(SESSION, T0),
      ordinaryRow(SESSION, T0 + 10_000, 10_000),
      ordinaryRow(SESSION, T0 + 50_000, 90_000),
      compactionRow(SESSION, T0 + 60_000),
      ordinaryRow(SESSION, T0 + 70_000, 30_000),
      ordinaryRow(SESSION, T0 + 100_000, 40_000),
      compactionRow(SESSION, T0 + 110_000),
      ordinaryRow(SESSION, T0 + 120_000, 30_000),
      ordinaryRow(SESSION, T0 + 150_000, 45_000)
    ];

    await withUsage(rows, async (url) => {
      const env = { COMPACTION_BREAKER_MAGPIE_URL: url };
      await runHook(script, dir, T0, event(), env);
      const warned = await runHook(script, dir, T0 + 60_000, event(), env);
      expect(warned.continue).toBe(true);
      expect(warned.systemMessage).toContain("oversized-output");

      for (const now of [T0 + 110_000, T0 + 160_000]) {
        const result = await runHook(script, dir, now, event(), env);
        expect(result.continue).toBe(true);
        expect(result.stopReason).toBeUndefined();
      }

      const session = stateOf(dir).sessions[`precompact:${SESSION}`];
      expect(session.churnStreak).toBe(0);
      expect(session.warnedAt).toBe(0);
    });
  });

  test("fails open when the usage API is unreachable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "precompact-"));
    const env = {
      COMPACTION_BREAKER_MAGPIE_URL: "http://127.0.0.1:1",
      COMPACTION_BREAKER_USAGE_TIMEOUT_MS: "100"
    };

    expect((await runHook(script, dir, T0, event(), env)).continue).toBe(true);
    expect((await runHook(script, dir, T0 + 60_000, event(), env)).continue).toBe(true);

    const session = stateOf(dir).sessions[`precompact:${SESSION}`];
    expect(["network", "timeout"]).toContain(session.lastUsageReason);
    expect(session.lastCheckpoint).toBe("");
  });

  test("manual compaction is never counted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "precompact-"));

    for (let index = 0; index < 5; index += 1) {
      expect((await runHook(script, dir, T0 + index * 10_000, event(SESSION, "manual"))).continue).toBe(true);
    }
    expect((await runHook(script, dir, T0 + 100_000, event())).continue).toBe(true);

    const session = stateOf(dir).sessions[`precompact:${SESSION}`];
    expect(session.compactionTimes).toHaveLength(1);
    expect(session.lastCheckpoint).toBe("");
  });

  test("compactions spread beyond the window do not trip", async () => {
    const dir = mkdtempSync(join(tmpdir(), "precompact-"));

    expect((await runHook(script, dir, T0, event())).continue).toBe(true);
    expect((await runHook(script, dir, T0 + 11 * 60_000, event())).continue).toBe(true);
    expect((await runHook(script, dir, T0 + 22 * 60_000, event())).continue).toBe(true);
  });

  test("an expired warning is cleared and warns again instead of blocking", async () => {
    const dir = mkdtempSync(join(tmpdir(), "precompact-"));
    const rows = refillRows(SESSION, [{ at: T0 }, { at: T0 + 60_000 }]);

    await withUsage(rows, async (url) => {
      const env = { COMPACTION_BREAKER_MAGPIE_URL: url };
      await runHook(script, dir, T0, event(), env);
      expect((await runHook(script, dir, T0 + 60_000, event(), env)).systemMessage).toContain("warning");

      expect((await runHook(script, dir, T0 + 14 * 60_000, event(), env)).continue).toBe(true);
      expect(stateOf(dir).sessions[`precompact:${SESSION}`].warnedAt).toBe(0);
    });
  });

  test("observe mode records the state but lets every compaction run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "precompact-"));
    const rows = refillRows(SESSION, [
      { at: T0 },
      { at: T0 + 60_000 },
      { at: T0 + 120_000 }
    ]);

    await withUsage(rows, async (url) => {
      const env = {
        COMPACTION_BREAKER_MAGPIE_URL: url,
        COMPACTION_BREAKER_CODEX_MODE: "observe"
      };

      expect((await runHook(script, dir, T0, event(), env)).continue).toBe(true);
      expect((await runHook(script, dir, T0 + 60_000, event(), env)).continue).toBe(true);
      expect((await runHook(script, dir, T0 + 120_000, event(), env)).continue).toBe(true);
      expect(existsSync(checkpointOf(dir))).toBe(true);
      expect(readFileSync(checkpointOf(dir), "utf8")).toContain("Compaction breaker warning");
    });
  });

  test("a malformed payload fails open", async () => {
    const dir = mkdtempSync(join(tmpdir(), "precompact-"));
    expect((await runHook(script, dir, T0, "not json")).continue).toBe(true);
  });
});
