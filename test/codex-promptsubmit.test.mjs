import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const precompact = fileURLToPath(new URL("../bin/codex-precompact.mjs", import.meta.url));
const sessionstart = fileURLToPath(new URL("../bin/codex-sessionstart.mjs", import.meta.url));
const promptsubmit = fileURLToPath(new URL("../bin/codex-promptsubmit.mjs", import.meta.url));

function run(script, configDir, now, payload, env = {}) {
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

function precompactEvent(session) {
  return {
    session_id: session,
    trigger: "auto",
    hook_event_name: "PreCompact",
    transcript_path: "/tmp/transcript.jsonl",
    cwd: "/tmp/project"
  };
}

function promptEvent(session) {
  return {
    session_id: session,
    turn_id: "turn-2",
    prompt: "继续",
    hook_event_name: "UserPromptSubmit",
    transcript_path: "/tmp/transcript.jsonl",
    cwd: "/tmp/project"
  };
}

function startEvent(session) {
  return {
    session_id: session,
    source: "compact",
    hook_event_name: "SessionStart",
    transcript_path: "/tmp/transcript.jsonl",
    cwd: "/tmp/project"
  };
}

function compact(dir, session, times, env = {}) {
  return times.map((now) => run(precompact, dir, now, precompactEvent(session), env));
}

describe("Codex UserPromptSubmit hook", () => {
  test("injects the warning on the next user prompt and only once", () => {
    const dir = mkdtempSync(join(tmpdir(), "promptsubmit-"));
    const t0 = 1_000_000;
    compact(dir, "session-1", [t0, t0 + 60_000, t0 + 120_000]);

    const out = run(promptsubmit, dir, t0 + 121_000, promptEvent("session-1"));
    expect(out.continue).toBe(true);
    expect(out.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
    expect(out.hookSpecificOutput.additionalContext).toContain("compaction-breaker");
    expect(out.hookSpecificOutput.additionalContext).toContain("checkpoint");
    expect(out.hookSpecificOutput.additionalContext).toContain("5 次");

    const again = run(promptsubmit, dir, t0 + 122_000, promptEvent("session-1"));
    expect(again.continue).toBe(true);
    expect(again.hookSpecificOutput).toBeUndefined();
  });

  test("injects the blocked checkpoint when compaction was stopped and no SessionStart fires", () => {
    const dir = mkdtempSync(join(tmpdir(), "promptsubmit-"));
    const t0 = 2_000_000;
    const results = compact(dir, "session-1", [
      t0,
      t0 + 60_000,
      t0 + 120_000,
      t0 + 180_000,
      t0 + 240_000
    ]);
    expect(results[4].continue).toBe(false);

    const out = run(promptsubmit, dir, t0 + 241_000, promptEvent("session-1"));
    expect(out.continue).toBe(true);
    expect(out.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
    expect(out.hookSpecificOutput.additionalContext).toContain("已被中止");
    expect(out.hookSpecificOutput.additionalContext).toContain("等待决定");
  });

  test("does not double-inject when SessionStart already delivered the warning", () => {
    const dir = mkdtempSync(join(tmpdir(), "promptsubmit-"));
    const t0 = 3_000_000;
    compact(dir, "session-1", [t0, t0 + 60_000, t0 + 120_000]);

    const started = run(sessionstart, dir, t0 + 121_000, startEvent("session-1"));
    expect(started.hookSpecificOutput.additionalContext).toContain("compaction-breaker");

    const out = run(promptsubmit, dir, t0 + 122_000, promptEvent("session-1"));
    expect(out.continue).toBe(true);
    expect(out.hookSpecificOutput).toBeUndefined();
  });

  test("still injects the block after SessionStart already delivered the earlier warning", () => {
    const dir = mkdtempSync(join(tmpdir(), "promptsubmit-"));
    const t0 = 3_500_000;
    compact(dir, "session-1", [t0, t0 + 60_000, t0 + 120_000]);

    const started = run(sessionstart, dir, t0 + 121_000, startEvent("session-1"));
    expect(started.hookSpecificOutput.additionalContext).toContain("这次压缩已放行");

    compact(dir, "session-1", [t0 + 180_000, t0 + 240_000]);
    const out = run(promptsubmit, dir, t0 + 241_000, promptEvent("session-1"));
    expect(out.continue).toBe(true);
    expect(out.hookSpecificOutput.additionalContext).toContain("已被中止");
    expect(out.hookSpecificOutput.additionalContext).toContain("等待决定");
  });

  test("does not inject without a warning", () => {
    const dir = mkdtempSync(join(tmpdir(), "promptsubmit-"));
    const out = run(promptsubmit, dir, 4_000_000, promptEvent("fresh"));
    expect(out.continue).toBe(true);
    expect(out.hookSpecificOutput).toBeUndefined();
  });

  test("observe mode records the warning but never injects into the agent", () => {
    const dir = mkdtempSync(join(tmpdir(), "promptsubmit-"));
    const t0 = 5_000_000;
    const env = { COMPACTION_BREAKER_CODEX_MODE: "observe" };
    compact(dir, "session-1", [t0, t0 + 60_000, t0 + 120_000], env);

    const out = run(promptsubmit, dir, t0 + 121_000, promptEvent("session-1"), env);
    expect(out.continue).toBe(true);
    expect(out.hookSpecificOutput).toBeUndefined();
  });

  test("advisory mode never claims a compaction was blocked", () => {
    const dir = mkdtempSync(join(tmpdir(), "promptsubmit-"));
    const t0 = 5_500_000;
    const env = { COMPACTION_BREAKER_CODEX_MODE: "advisory" };
    const results = compact(
      dir,
      "session-1",
      [t0, t0 + 60_000, t0 + 120_000, t0 + 180_000, t0 + 240_000],
      env
    );
    expect(results[4].continue).toBe(true);

    const out = run(promptsubmit, dir, t0 + 241_000, promptEvent("session-1"), env);
    expect(out.continue).toBe(true);
    expect(out.hookSpecificOutput.additionalContext).not.toContain("已被中止");
  });

  test("a malformed payload fails open", () => {
    const dir = mkdtempSync(join(tmpdir(), "promptsubmit-"));
    const out = run(promptsubmit, dir, 6_000_000, "{not json");
    expect(out).toEqual({ continue: true });
  });
});
