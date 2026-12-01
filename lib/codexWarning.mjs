import { loadState, pruneState, resolveDataDir, saveState } from "./store.mjs";

const DEFAULTS = {
  mode: "enforce",
  windowMinutes: 10,
  blockThreshold: 5,
  cooldownMinutes: 30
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
    blockThreshold: numberFromEnv("COMPACTION_BREAKER_BLOCK_THRESHOLD", DEFAULTS.blockThreshold, 2),
    cooldownMinutes: numberFromEnv("COMPACTION_BREAKER_COOLDOWN_MINUTES", DEFAULTS.cooldownMinutes, 0),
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

function warningText(session, optionsNow) {
  const checkpoint = session.lastCheckpoint || "（未找到 checkpoint 路径，请运行 `bun bin/breaker.mjs checkpoints`）";
  return [
    `[compaction-breaker] 本会话在 ${optionsNow.windowMinutes} 分钟内已自动压缩 ${session.warnCount} 次，达到预警线。这次压缩已放行，但请立即收敛。`,
    "",
    "接下来：",
    "1. 不要整文件重读；用 `rg -n -C` 只读相关片段，单次命令输出控制在 200 行以内。",
    `2. 先把当前目标、已验证内容、排除项、下一步、不要重读的文件写进 checkpoint，内容用用户使用的语言：${checkpoint}`,
    "3. 减少大段 `cat`/`sed` 输出，避免上下文再次快速膨胀。",
    "4. 如果下一步需要决策、计划有冲突或超出边界，停下来问用户。",
    "",
    `同一窗口内达到 ${optionsNow.blockThreshold} 次自动压缩时，那一次压缩会被中止。`
  ].join("\n");
}

function blockedText(session, optionsNow) {
  const checkpoint = session.lastCheckpoint || "（未找到 checkpoint 路径，请运行 `bun bin/breaker.mjs checkpoints`）";
  const count = session.blockedCount || optionsNow.blockThreshold;
  return [
    `[compaction-breaker] 本会话在 ${optionsNow.windowMinutes} 分钟内第 ${count} 次自动压缩已被中止（阻断线 ${optionsNow.blockThreshold} 次）。控制权已交回用户。`,
    "",
    `插件已写入 checkpoint：${checkpoint}`,
    "",
    "请立即用用户使用的语言填写：",
    "1. 当前目标，一句话。",
    "2. 已完成并验证的工作，以及证明它的命令或测试。",
    "3. 已排除、不要重试的方向。",
    "4. 下一步具体动作。",
    "5. 不要整文件重读的文件，以及真正需要的小范围。",
    "",
    "填完后向用户报告并等待决定；在用户回复前不要继续推进实现。",
    "不要整文件重读；用 `rg -n -C` 只读相关片段。"
  ].join("\n");
}

export function injectWarning(payload, hookEventName) {
  const optionsNow = options();
  if (optionsNow.mode === "off" || optionsNow.mode === "observe") return { continue: true };

  const key = sessionKey(payload);
  if (!key) return { continue: true };

  const now = nowMs();
  const dir = resolveDataDir({ dataDir: optionsNow.dataDir });
  const state = loadState(dir);
  pruneState(state, now);

  const session = state.sessions[key];
  if (!session || !session.warnedAt) return { continue: true };

  const blockedAt = Number(session.blockedAt) || 0;
  if (blockedAt) {
    if (session.blockInjectedAt) return { continue: true };
    if (now - blockedAt > optionsNow.cooldownMinutes * 60 * 1000) return { continue: true };
  } else {
    if (session.warnInjectedAt) return { continue: true };
    if (now - session.warnedAt > optionsNow.windowMinutes * 60 * 1000) return { continue: true };
  }

  if (blockedAt) {
    session.blockInjectedAt = now;
  } else {
    session.warnInjectedAt = now;
  }
  session.lastSeenAt = now;
  saveState(dir, state);

  return {
    continue: true,
    hookSpecificOutput: {
      hookEventName,
      additionalContext: blockedAt ? blockedText(session, optionsNow) : warningText(session, optionsNow)
    }
  };
}
