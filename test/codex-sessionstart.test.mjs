import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { refillRows, runHook, startUsageServer } from "./helpers.mjs";

const precompact = fileURLToPath(new URL("../bin/codex-precompact.mjs", import.meta.url));
const sessionstart = fileURLToPath(new URL("../bin/codex-sessionstart.mjs", import.meta.url));
const SESSION = "session-1";
const T0 = Date.UTC(2026, 0, 1, 12, 0, 0);

function precompactEvent(session = SESSION) {
  return {
    session_id: session,
    trigger: "auto",
    hook_event_name: "PreCompact",
    transcript_path: "/tmp/transcript.jsonl",
    cwd: "/tmp/project"
  };
}

function startEvent(session = SESSION, source = "compact") {
  return {
    session_id: session,
    source,
    hook_event_name: "SessionStart",
    transcript_path: "/tmp/transcript.jsonl",
    cwd: "/tmp/project"
  };
}

async function warnOnce(dir, session, env = {}) {
  await runHook(precompact, dir, T0, precompactEvent(session), env);
  return runHook(precompact, dir, T0 + 60_000, precompactEvent(session), env);
}

async function withUsage(rows, callback) {
  const server = startUsageServer(rows);
  try {
    return await callback(server.url);
  } finally {
    server.stop();
  }
}

describe("Codex SessionStart hook", () => {
  test("injects a convergence warning after the PreCompact warning", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sessionstart-"));
    const rows = refillRows(SESSION, [{ at: T0 }, { at: T0 + 60_000 }]);

    await withUsage(rows, async (url) => {
      const env = { COMPACTION_BREAKER_MAGPIE_URL: url };
      expect((await warnOnce(dir, SESSION, env)).systemMessage).toContain("warning");

      const out = await runHook(sessionstart, dir, T0 + 61_000, startEvent());
      expect(out.continue).toBe(true);
      expect(out.hookSpecificOutput.hookEventName).toBe("SessionStart");
      expect(out.hookSpecificOutput.additionalContext).toContain("compaction-breaker");
      expect(out.hookSpecificOutput.additionalContext).toContain("不要整文件重读");

      const again = await runHook(sessionstart, dir, T0 + 62_000, startEvent());
      expect(again.continue).toBe(true);
      expect(again.hookSpecificOutput).toBeUndefined();
    });
  });

  test("does not inject on non-compact session starts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sessionstart-"));
    const rows = refillRows(SESSION, [{ at: T0 }, { at: T0 + 60_000 }]);

    await withUsage(rows, async (url) => {
      const env = { COMPACTION_BREAKER_MAGPIE_URL: url };
      await warnOnce(dir, SESSION, env);

      const out = await runHook(sessionstart, dir, T0 + 61_000, startEvent(SESSION, "startup"));
      expect(out.continue).toBe(true);
      expect(out.hookSpecificOutput).toBeUndefined();
    });
  });

  test("does not inject without a warning", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sessionstart-"));
    const out = await runHook(sessionstart, dir, T0, startEvent("fresh"));
    expect(out.continue).toBe(true);
    expect(out.hookSpecificOutput).toBeUndefined();
  });

  test("observe mode records the warning but does not inject into the agent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sessionstart-"));
    const rows = refillRows(SESSION, [{ at: T0 }, { at: T0 + 60_000 }]);

    await withUsage(rows, async (url) => {
      const env = {
        COMPACTION_BREAKER_MAGPIE_URL: url,
        COMPACTION_BREAKER_CODEX_MODE: "observe"
      };
      await warnOnce(dir, SESSION, env);

      const out = await runHook(sessionstart, dir, T0 + 61_000, startEvent(), env);
      expect(out.continue).toBe(true);
      expect(out.hookSpecificOutput).toBeUndefined();
    });
  });
});
