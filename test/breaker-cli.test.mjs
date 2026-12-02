import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./helpers.mjs";

const pluginVersion = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8")
).version;

function createState(sessions = {}) {
  const root = mkdtempSync(join(tmpdir(), "breaker-cli-"));
  const dir = join(root, "magpie", "compaction-breaker");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "state.json"),
    `${JSON.stringify({ version: 1, sessions })}\n`
  );
  return { root, dir };
}

describe("breaker CLI", () => {
  test("status prints sessions and plugin version", async () => {
    const now = Date.now();
    const checkpoint = "/tmp/session-a-checkpoint.md";
    const { root, dir } = createState({
      "session-a": {
        lastSeenAt: now,
        fastStreak: 4,
        tripCount: 2,
        normalTurnsSinceCompaction: 1,
        warnedAt: now,
        pluginVersion,
        lastCheckpoint: checkpoint
      }
    });

    const result = await runCli(["status"], root);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`data: ${dir}`);
    expect(result.stdout).toContain(`state: ${join(dir, "state.json")}`);
    expect(result.stdout).toContain(`plugin: ${pluginVersion}`);
    expect(result.stdout).toContain("WARNED");
    expect(result.stdout).toContain(`v${pluginVersion}`);
    expect(result.stdout).toContain(`checkpoint: ${checkpoint}`);
  });

  test("status explains that state has not been written yet", async () => {
    const root = mkdtempSync(join(tmpdir(), "breaker-cli-empty-"));

    const result = await runCli(["status"], root);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("no sessions recorded");
    expect(result.stdout).toContain("state file does not exist yet");
  });

  test("path prints the resolved data directory", async () => {
    const root = mkdtempSync(join(tmpdir(), "breaker-cli-path-"));

    const result = await runCli(["path"], root);

    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe(join(root, "magpie", "compaction-breaker"));
  });

  test("checkpoints lists only markdown files in sorted order", async () => {
    const { root, dir } = createState();
    const checkpoints = join(dir, "checkpoints");
    mkdirSync(checkpoints);
    writeFileSync(join(checkpoints, "2026-12-02-b.md"), "");
    writeFileSync(join(checkpoints, "2026-12-01-a.md"), "");
    writeFileSync(join(checkpoints, "notes.txt"), "");

    const result = await runCli(["checkpoints"], root);

    expect(result.code).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([
      join(checkpoints, "2026-12-01-a.md"),
      join(checkpoints, "2026-12-02-b.md")
    ]);
  });

  test("reset clears the matching session and saves state", async () => {
    const { root, dir } = createState({
      "session-a": {
        lastSeenAt: Date.now(),
        fastStreak: 4,
        churnStreak: 3,
        attemptTimes: [1],
        compactionTimes: [2],
        warnedAt: 3,
        warnCount: 1,
        warnInjectedAt: 4,
        blockedAt: 5,
        blockedCount: 1,
        blockInjectedAt: 6,
        tripUntil: 7,
        compactionsSeen: 8,
        suppressed: true
      }
    });

    const result = await runCli(["reset", "session-a"], root);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("reset session-a");
    const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
    expect(state.sessions["session-a"]).toMatchObject({
      fastStreak: 0,
      churnStreak: 0,
      attemptTimes: [],
      compactionTimes: [],
      warnedAt: 0,
      warnCount: 0,
      warnInjectedAt: 0,
      blockedAt: 0,
      blockedCount: 0,
      blockInjectedAt: 0,
      tripUntil: 0,
      compactionsSeen: 0,
      suppressed: false
    });
  });

  test("reset requires a session argument", async () => {
    const root = mkdtempSync(join(tmpdir(), "breaker-cli-reset-"));

    const result = await runCli(["reset"], root);

    expect(result.code).toBe(2);
    expect(result.stderr).toContain("usage: breaker reset <session|--all>");
  });

  test("an unknown command exits with usage", async () => {
    const root = mkdtempSync(join(tmpdir(), "breaker-cli-unknown-"));

    const result = await runCli(["unknown"], root);

    expect(result.code).toBe(2);
    expect(result.stderr).toContain(
      "usage: breaker [status|checkpoints|path|reset <session|--all>]"
    );
  });
});
