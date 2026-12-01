#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { loadState, pruneState, resolveDataDir, saveState } from "../lib/store.mjs";

const DEFAULTS = {
  mode: "enforce",
  windowMinutes: 10
};

function numberFromEnv(name, fallback, min) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, value);
}

function options() {
  return {
    mode: String(process.env.COMPACTION_BREAKER_CODEX_MODE || DEFAULTS.mode).toLowerCase(),
    windowMinutes: numberFromEnv("COMPACTION_BREAKER_WINDOW_MINUTES", DEFAULTS.windowMinutes, 1),
    dataDir: process.env.COMPACTION_BREAKER_DATA_DIR || ""
  };
}

function nowMs() {
  const value = Number(process.env.COMPACTION_BREAKER_NOW);
  return Number.isFinite(value) && value > 0 ? value : Date.now();
}

function sessionKey(payload) {
  for (const value of [payload.session_id, payload.thread_id, payload.conversation_id]) {
    if (typeof value === "string" && value.trim()) return `precompact:${value.trim().slice(0, 200)}`;
  }
  return "";
}

function warningText(session) {
  return [
    "[compaction-breaker] 本会话的自动压缩次数已达到预警线；这次压缩已放行，但请立即收敛。",
    "",
    "接下来：",
    "1. 不要整文件重读；用 `rg -n -C` 只读相关片段，单次命令输出控制在 200 行以内。",
    "2. 先把当前目标、已验证内容、排除项、下一步、不要重读的文件写进 checkpoint，内容用用户使用的语言。",
    "3. 减少大段 `cat`/`sed` 输出，避免上下文再次快速膨胀。",
    "4. 如果下一步需要决策、计划有冲突或超出边界，停下来问用户。",
    "",
    `窗口内已压缩 ${session.warnCount} 次；再达到阻断线时，下一次自动压缩会被中止。`
  ].join("\n");
}

function decide(payload) {
  const optionsNow = options();
  if (optionsNow.mode === "off" || optionsNow.mode === "observe") return { continue: true };
  if (String(payload.source || "") !== "compact") return { continue: true };

  const key = sessionKey(payload);
  if (!key) return { continue: true };

  const now = nowMs();
  const dir = resolveDataDir({ dataDir: optionsNow.dataDir });
  const state = loadState(dir);
  pruneState(state, now);

  const session = state.sessions[key];
  if (!session || !session.warnedAt) return { continue: true };
  if (session.warnInjectedAt) return { continue: true };
  if (now - session.warnedAt > optionsNow.windowMinutes * 60 * 1000) return { continue: true };

  session.warnInjectedAt = now;
  session.lastSeenAt = now;
  saveState(dir, state);

  return {
    continue: true,
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: warningText(session)
    }
  };
}

try {
  const input = readFileSync(0, "utf8");
  process.stdout.write(`${JSON.stringify(decide(JSON.parse(input)))}\n`);
} catch {
  // A warning hook must never break a session: any failure lets it continue.
  process.stdout.write('{"continue":true}\n');
}
