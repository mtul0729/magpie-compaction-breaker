import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const precompact = fileURLToPath(new URL("../bin/codex-precompact.mjs", import.meta.url));
const sessionstart = fileURLToPath(new URL("../bin/codex-sessionstart.mjs", import.meta.url));

function run(script, configDir, now, payload, env = {}) {
  const result = spawnSync(process.execPath, [script], {
    input: JSON.stringify(payload),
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

function startEvent(session, source = "compact") {
  return {
    session_id: session,
    source,
    hook_event_name: "SessionStart",
    transcript_path: "/tmp/transcript.jsonl",
    cwd: "/tmp/project"
  };
}

function warnOnce(dir, session, t0) {
  run(precompact, dir, t0, precompactEvent(session));
  run(precompact, dir, t0 + 60_000, precompactEvent(session));
  return run(precompact, dir, t0 + 120_000, precompactEvent(session));
}

describe("Codex SessionStart hook", () => {
  test("injects a convergence warning after the PreCompact warning", () => {
    const dir = mkdtempSync(join(tmpdir(), "sessionstart-"));
    const t0 = 1_000_000;

    expect(warnOnce(dir, "session-1", t0).systemMessage).toContain("warning");

    const out = run(sessionstart, dir, t0 + 121_000, startEvent("session-1"));
    expect(out.continue).toBe(true);
    expect(out.hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(out.hookSpecificOutput.additionalContext).toContain("compaction-breaker");
    expect(out.hookSpecificOutput.additionalContext).toContain("不要整文件重读");

    const again = run(sessionstart, dir, t0 + 122_000, startEvent("session-1"));
    expect(again.continue).toBe(true);
    expect(again.hookSpecificOutput).toBeUndefined();
  });

  test("does not inject on non-compact session starts", () => {
    const dir = mkdtempSync(join(tmpdir(), "sessionstart-"));
    const t0 = 2_000_000;
    warnOnce(dir, "session-1", t0);

    const out = run(sessionstart, dir, t0 + 121_000, startEvent("session-1", "startup"));
    expect(out.continue).toBe(true);
    expect(out.hookSpecificOutput).toBeUndefined();
  });

  test("does not inject without a warning", () => {
    const dir = mkdtempSync(join(tmpdir(), "sessionstart-"));
    const out = run(sessionstart, dir, 3_000_000, startEvent("fresh"));
    expect(out.continue).toBe(true);
    expect(out.hookSpecificOutput).toBeUndefined();
  });

  test("observe mode records the warning but does not inject into the agent", () => {
    const dir = mkdtempSync(join(tmpdir(), "sessionstart-"));
    const t0 = 4_000_000;
    const env = { COMPACTION_BREAKER_CODEX_MODE: "observe" };
    run(precompact, dir, t0, precompactEvent("session-1"), env);
    run(precompact, dir, t0 + 60_000, precompactEvent("session-1"), env);
    run(precompact, dir, t0 + 120_000, precompactEvent("session-1"), env);

    const out = run(sessionstart, dir, t0 + 121_000, startEvent("session-1"), env);
    expect(out.continue).toBe(true);
    expect(out.hookSpecificOutput).toBeUndefined();
  });
});
