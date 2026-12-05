import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { refillRows, runHook, startUsageServer } from "./helpers.mjs";

const precompact = fileURLToPath(new URL("../bin/codex-precompact.mjs", import.meta.url));
const sessionstart = fileURLToPath(new URL("../bin/codex-sessionstart.mjs", import.meta.url));
const promptsubmit = fileURLToPath(new URL("../bin/codex-promptsubmit.mjs", import.meta.url));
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

function promptEvent(session = SESSION) {
  return {
    session_id: session,
    turn_id: "turn-2",
    prompt: "继续",
    hook_event_name: "UserPromptSubmit",
    transcript_path: "/tmp/transcript.jsonl",
    cwd: "/tmp/project"
  };
}

function startEvent(session = SESSION) {
  return {
    session_id: session,
    source: "compact",
    hook_event_name: "SessionStart",
    transcript_path: "/tmp/transcript.jsonl",
    cwd: "/tmp/project"
  };
}

async function compact(dir, session, times, env = {}) {
  const results = [];
  for (const now of times) {
    results.push(await runHook(precompact, dir, now, precompactEvent(session), env));
  }
  return results;
}

async function withUsage(rows, callback) {
  const server = startUsageServer(rows);
  try {
    return await callback(server.url);
  } finally {
    server.stop();
  }
}

describe("Codex UserPromptSubmit hook", () => {
  test("injects the warning on the next user prompt and only once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "promptsubmit-"));
    const rows = refillRows(SESSION, [{ at: T0 }, { at: T0 + 60_000 }]);

    await withUsage(rows, async (url) => {
      const env = { COMPACTION_BREAKER_MAGPIE_URL: url };
      await compact(dir, SESSION, [T0, T0 + 60_000], env);

      const out = await runHook(promptsubmit, dir, T0 + 61_000, promptEvent());
      expect(out.continue).toBe(true);
      expect(out.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
      expect(out.hookSpecificOutput.additionalContext).toContain("compaction-breaker");
      expect(out.hookSpecificOutput.additionalContext).toContain("checkpoint");
      expect(out.hookSpecificOutput.additionalContext).toContain("3.5x");
      expect(out.hookSpecificOutput.additionalContext).toContain("当前目标 + 下一步");
      expect(out.hookSpecificOutput.additionalContext).toContain("新任务");
      expect(out.hookSpecificOutput.additionalContext).not.toContain("已验证内容");

      const again = await runHook(promptsubmit, dir, T0 + 62_000, promptEvent());
      expect(again.continue).toBe(true);
      expect(again.hookSpecificOutput).toBeUndefined();
    });
  });

  test("injects the blocked checkpoint when compaction was stopped and no SessionStart fires", async () => {
    const dir = mkdtempSync(join(tmpdir(), "promptsubmit-"));
    const rows = refillRows(SESSION, [
      { at: T0 },
      { at: T0 + 60_000 },
      { at: T0 + 120_000 }
    ]);

    await withUsage(rows, async (url) => {
      const env = { COMPACTION_BREAKER_MAGPIE_URL: url };
      const results = await compact(dir, SESSION, [T0, T0 + 60_000, T0 + 120_000], env);
      expect(results[2].continue).toBe(false);

      const out = await runHook(promptsubmit, dir, T0 + 121_000, promptEvent());
      expect(out.continue).toBe(true);
      expect(out.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
      expect(out.hookSpecificOutput.additionalContext).toContain("已被中止");
      expect(out.hookSpecificOutput.additionalContext).toContain("等待决定");
    });
  });

  test("does not double-inject when SessionStart already delivered the warning", async () => {
    const dir = mkdtempSync(join(tmpdir(), "promptsubmit-"));
    const rows = refillRows(SESSION, [{ at: T0 }, { at: T0 + 60_000 }]);

    await withUsage(rows, async (url) => {
      const env = { COMPACTION_BREAKER_MAGPIE_URL: url };
      await compact(dir, SESSION, [T0, T0 + 60_000], env);

      const started = await runHook(sessionstart, dir, T0 + 61_000, startEvent());
      expect(started.hookSpecificOutput.additionalContext).toContain("compaction-breaker");

      const out = await runHook(promptsubmit, dir, T0 + 62_000, promptEvent());
      expect(out.continue).toBe(true);
      expect(out.hookSpecificOutput).toBeUndefined();
    });
  });

  test("still injects the block after SessionStart already delivered the earlier warning", async () => {
    const dir = mkdtempSync(join(tmpdir(), "promptsubmit-"));
    const rows = refillRows(SESSION, [
      { at: T0 },
      { at: T0 + 60_000 },
      { at: T0 + 120_000 }
    ]);

    await withUsage(rows, async (url) => {
      const env = { COMPACTION_BREAKER_MAGPIE_URL: url };
      await compact(dir, SESSION, [T0, T0 + 60_000], env);

      const started = await runHook(sessionstart, dir, T0 + 61_000, startEvent());
      expect(started.hookSpecificOutput.additionalContext).toContain("这次压缩已放行");

      const blocked = await runHook(precompact, dir, T0 + 120_000, precompactEvent(), env);
      expect(blocked.continue).toBe(false);

      const out = await runHook(promptsubmit, dir, T0 + 121_000, promptEvent());
      expect(out.continue).toBe(true);
      expect(out.hookSpecificOutput.additionalContext).toContain("已被中止");
      expect(out.hookSpecificOutput.additionalContext).toContain("等待决定");
    });
  });

  test("keeps the block reason when a productive compaction follows the block", async () => {
    const dir = mkdtempSync(join(tmpdir(), "promptsubmit-"));
    const rows = refillRows(SESSION, [
      { at: T0 },
      { at: T0 + 60_000 },
      { at: T0 + 120_000 },
      { at: T0 + 180_000, post: 30_000, pre: 32_000 }
    ]);

    await withUsage(rows, async (url) => {
      const env = { COMPACTION_BREAKER_MAGPIE_URL: url };
      const results = await compact(dir, SESSION, [T0, T0 + 60_000, T0 + 120_000], env);
      expect(results[2].continue).toBe(false);

      // A productive compaction inside the cooldown resets the streak but must
      // not erase the pending block explanation.
      const allowed = await runHook(precompact, dir, T0 + 180_000, precompactEvent(), env);
      expect(allowed.continue).toBe(true);

      const out = await runHook(promptsubmit, dir, T0 + 181_000, promptEvent());
      expect(out.continue).toBe(true);
      expect(out.hookSpecificOutput.additionalContext).toContain("已被中止");
      expect(out.hookSpecificOutput.additionalContext).toContain("等待决定");
    });
  });

  test("injects a short reminder for each allowed pass during the cooldown", async () => {
    const dir = mkdtempSync(join(tmpdir(), "promptsubmit-"));
    const rows = refillRows(SESSION, [
      { at: T0 },
      { at: T0 + 60_000 },
      { at: T0 + 120_000 },
      { at: T0 + 180_000 }
    ]);

    await withUsage(rows, async (url) => {
      const env = { COMPACTION_BREAKER_MAGPIE_URL: url };
      const warned = await compact(dir, SESSION, [T0, T0 + 60_000], env);
      expect(warned[1].systemMessage).toContain("This is a warning");
      await runHook(promptsubmit, dir, T0 + 61_000, promptEvent());

      const blocked = await runHook(precompact, dir, T0 + 120_000, precompactEvent(), env);
      expect(blocked.continue).toBe(false);

      const blockedNote = await runHook(promptsubmit, dir, T0 + 121_000, promptEvent());
      expect(blockedNote.hookSpecificOutput.additionalContext).toContain("已被中止");

      const allowed = await runHook(precompact, dir, T0 + 180_000, precompactEvent(), env);
      expect(allowed.continue).toBe(true);
      expect(allowed.systemMessage).toContain("low-yield compaction loop");

      const reminder = await runHook(promptsubmit, dir, T0 + 181_000, promptEvent());
      expect(reminder.continue).toBe(true);
      expect(reminder.hookSpecificOutput.additionalContext).toContain("仍在低产出压缩循环");
      expect(reminder.hookSpecificOutput.additionalContext).toContain("已放行");

      const again = await runHook(promptsubmit, dir, T0 + 182_000, promptEvent());
      expect(again.hookSpecificOutput).toBeUndefined();
    });
  });

  test("does not inject without a warning", async () => {
    const dir = mkdtempSync(join(tmpdir(), "promptsubmit-"));
    const out = await runHook(promptsubmit, dir, T0, promptEvent("fresh"));
    expect(out.continue).toBe(true);
    expect(out.hookSpecificOutput).toBeUndefined();
  });

  test("observe mode records the warning but never injects into the agent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "promptsubmit-"));
    const rows = refillRows(SESSION, [{ at: T0 }, { at: T0 + 60_000 }]);

    await withUsage(rows, async (url) => {
      const env = {
        COMPACTION_BREAKER_MAGPIE_URL: url,
        COMPACTION_BREAKER_CODEX_MODE: "observe"
      };
      await compact(dir, SESSION, [T0, T0 + 60_000], env);

      const out = await runHook(promptsubmit, dir, T0 + 61_000, promptEvent(), env);
      expect(out.continue).toBe(true);
      expect(out.hookSpecificOutput).toBeUndefined();
    });
  });

  test("advisory mode never claims a compaction was blocked", async () => {
    const dir = mkdtempSync(join(tmpdir(), "promptsubmit-"));
    const rows = refillRows(SESSION, [
      { at: T0 },
      { at: T0 + 60_000 },
      { at: T0 + 120_000 }
    ]);

    await withUsage(rows, async (url) => {
      const env = {
        COMPACTION_BREAKER_MAGPIE_URL: url,
        COMPACTION_BREAKER_CODEX_MODE: "advisory"
      };
      const results = await compact(dir, SESSION, [T0, T0 + 60_000, T0 + 120_000], env);
      expect(results[2].continue).toBe(true);

      const out = await runHook(promptsubmit, dir, T0 + 121_000, promptEvent(), env);
      expect(out.continue).toBe(true);
      expect(out.hookSpecificOutput.additionalContext).not.toContain("已被中止");
    });
  });

  test("a malformed payload fails open", async () => {
    const dir = mkdtempSync(join(tmpdir(), "promptsubmit-"));
    const out = await runHook(promptsubmit, dir, T0, "{not json");
    expect(out).toEqual({ continue: true });
  });
});
