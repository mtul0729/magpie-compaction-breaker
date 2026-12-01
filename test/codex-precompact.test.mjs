import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../bin/codex-precompact.mjs", import.meta.url));

function run(configDir, now, payload, env = {}) {
  const result = spawnSync(process.execPath, [script], {
    input: typeof payload === "string" ? payload : JSON.stringify(payload),
    env: {
      ...process.env,
      XDG_CONFIG_HOME: configDir,
      COMPACTION_BREAKER_NOW: String(now),
      ...env
    },
    encoding: "utf8"
  });
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout.trim());
}

function event(session, trigger = "auto", extra = {}) {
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
  return stateOf(configDir).sessions["precompact:session-1"].lastCheckpoint;
}

describe("Codex PreCompact hook", () => {
  test("third automatic compaction warns; fifth stops once", () => {
    const dir = mkdtempSync(join(tmpdir(), "precompact-"));
    const t0 = 1_000_000;

    expect(run(dir, t0, event("session-1")).continue).toBe(true);
    expect(run(dir, t0 + 60_000, event("session-1")).continue).toBe(true);

    const third = run(dir, t0 + 120_000, event("session-1"));
    expect(third.continue).toBe(true);
    expect(third.systemMessage).toContain("warning");
    expect(third.systemMessage).toContain("checkpoint");

    expect(existsSync(checkpointOf(dir))).toBe(true);
    expect(readFileSync(checkpointOf(dir), "utf8")).toContain("Compaction breaker warning");

    expect(run(dir, t0 + 180_000, event("session-1")).continue).toBe(true);

    const fifth = run(dir, t0 + 240_000, event("session-1"));
    expect(fifth.continue).toBe(false);
    expect(fifth.stopReason).toContain("compaction-breaker");
    expect(fifth.stopReason).toContain("warning was already issued");
    expect(readFileSync(checkpointOf(dir), "utf8")).toContain("Compaction breaker blocked");

    // maxRejects=1: the next compaction in the cooldown window is allowed.
    expect(run(dir, t0 + 300_000, event("session-1")).continue).toBe(true);
  });

  test("warning expires without blocking when the window passes", () => {
    const dir = mkdtempSync(join(tmpdir(), "precompact-"));
    const t0 = 6_000_000;

    expect(run(dir, t0, event("session-1")).continue).toBe(true);
    expect(run(dir, t0 + 60_000, event("session-1")).continue).toBe(true);
    expect(run(dir, t0 + 120_000, event("session-1")).systemMessage).toContain("warning");

    expect(run(dir, t0 + 14 * 60_000, event("session-1")).continue).toBe(true);
    expect(stateOf(dir).sessions["precompact:session-1"].warnedAt).toBe(0);
  });

  test("manual compaction is never counted", () => {
    const dir = mkdtempSync(join(tmpdir(), "precompact-"));
    const t0 = 2_000_000;

    for (let i = 0; i < 5; i += 1) {
      expect(run(dir, t0 + i * 10_000, event("session-1", "manual")).continue).toBe(true);
    }
    expect(run(dir, t0 + 100_000, event("session-1", "auto")).continue).toBe(true);
    const session = stateOf(dir).sessions["precompact:session-1"];
    expect(session.compactionTimes).toHaveLength(1);
    expect(session.lastCheckpoint).toBe("");
  });

  test("compactions spread beyond the window do not trip", () => {
    const dir = mkdtempSync(join(tmpdir(), "precompact-"));
    const t0 = 3_000_000;

    expect(run(dir, t0, event("session-1")).continue).toBe(true);
    expect(run(dir, t0 + 11 * 60_000, event("session-1")).continue).toBe(true);
    expect(run(dir, t0 + 22 * 60_000, event("session-1")).continue).toBe(true);
  });

  test("observe mode records a checkpoint but lets compaction run", () => {
    const dir = mkdtempSync(join(tmpdir(), "precompact-"));
    const t0 = 4_000_000;
    const env = { COMPACTION_BREAKER_CODEX_MODE: "observe" };

    expect(run(dir, t0, event("session-1"), env).continue).toBe(true);
    expect(run(dir, t0 + 60_000, event("session-1"), env).continue).toBe(true);
    expect(run(dir, t0 + 120_000, event("session-1"), env).continue).toBe(true);
    expect(existsSync(checkpointOf(dir))).toBe(true);
  });

  test("a malformed payload fails open", () => {
    const dir = mkdtempSync(join(tmpdir(), "precompact-"));
    expect(run(dir, 5_000_000, "not json").continue).toBe(true);
  });
});
