import { loadState, pruneState, resolveDataDir, saveState } from "./store.mjs";

const DEFAULTS = {
  mode: "enforce",
  windowMinutes: 10,
  blockThreshold: 2,
  frequencyThreshold: 3,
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
    frequencyThreshold: numberFromEnv(
      "COMPACTION_BREAKER_FREQUENCY_THRESHOLD",
      DEFAULTS.frequencyThreshold,
      2
    ),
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

function ratioText(value) {
  return Number.isFinite(value) && value > 0 ? `${value.toFixed(1)}x` : "未知倍数";
}

function tokensText(value) {
  return Number.isFinite(value) && value > 0 ? `+${Math.round(value).toLocaleString("en-US")}` : "未知";
}

function minutesText(value) {
  return Number.isFinite(value) ? value.toFixed(1) : "未知";
}

function percentText(value) {
  return Number.isFinite(value) && value >= 0 ? `${Math.round(value * 100)}%` : "未知";
}

function freedText(session) {
  if (!Number.isFinite(session.lastFreedFraction) || session.lastFreedFraction < 0) {
    return "上一次压缩释放了多少空间：未知";
  }
  return `上一次压缩只释放了 ${percentText(session.lastFreedFraction)} 的上下文`;
}

function causeText(session) {
  if (session.lastCause === "ineffective-compaction") {
    return "上一次压缩释放的空间太少，继续压缩也买不到多少可用上下文。请先填 checkpoint，然后建议换一个新会话或交给人，不要在同一会话里继续硬推。";
  }
  if (session.lastCause === "oversized-output") {
    return `回涨主要来自单个请求（${tokensText(session.lastMaxStepTokens)} tokens，占本次回涨的 ${percentText(session.lastDominantShare)}）。不要整文件重读；用 \`rg -n -C\` 只读相关片段，单次命令输出控制在 200 行以内。`;
  }
  if (session.lastCause === "context-churn") {
    return `回涨分散在 ${session.lastRequestsBetween} 个请求里。不要重新推导已有状态；先读 checkpoint，缩小搜索范围。`;
  }
  return "不要整文件重读；用 `rg -n -C` 只读相关片段，单次命令输出控制在 200 行以内。";
}

function warningText(session, optionsNow) {
  const checkpoint = session.lastCheckpoint || "（未找到 checkpoint 路径，请运行 `bun bin/breaker.mjs checkpoints`）";
  const next = optionsNow.mode === "enforce"
    ? `同一 ${optionsNow.windowMinutes} 分钟窗口内若连续低产出压缩达到 ${optionsNow.blockThreshold} 次，且自动压缩达到 ${optionsNow.frequencyThreshold} 次，那一次压缩会被中止。`
    : `同一 ${optionsNow.windowMinutes} 分钟窗口内若连续低产出压缩达到 ${optionsNow.blockThreshold} 次，且自动压缩达到 ${optionsNow.frequencyThreshold} 次，${optionsNow.mode} 模式只会记录“本应中止”，不会真正拦截。`;
  return [
    `[compaction-breaker] 检测到一次低产出压缩：上次压缩后 ${minutesText(session.lastRefillMinutes)} 分钟内，上下文重建到压缩后基线的 ${ratioText(session.lastRefillRatio)}（占工作窗口 ${percentText(session.lastRefillFraction)}，${tokensText(session.lastRefillTokens)} tokens，跨 ${session.lastRequestsBetween || 0} 个请求）；${freedText(session)}。这是连续第 ${session.warnCount} 次，这次压缩已放行，但请立即收敛。`,
    "",
    "接下来：",
    `1. ${causeText(session)}`,
    `2. 如果任务在继续，往 checkpoint 补一行“当前目标 + 下一步”，用用户使用的语言：${checkpoint}。如果这是刚开的新任务、还没有值得保存的状态，忽略这条，直接继续当前任务。`,
    "3. 减少大段 `cat`/`sed` 输出，避免上下文再次快速膨胀。",
    "4. 如果下一步需要决策、计划有冲突或超出边界，停下来问用户。",
    "",
    next
  ].join("\n");
}

function blockedText(session, optionsNow) {
  const checkpoint = session.lastCheckpoint || "（未找到 checkpoint 路径，请运行 `bun bin/breaker.mjs checkpoints`）";
  const count = session.blockedCount || optionsNow.blockThreshold;
  const autoCount = session.blockedAutoCompactions || optionsNow.frequencyThreshold;
  return [
    `[compaction-breaker] 本会话在 ${optionsNow.windowMinutes} 分钟内第 ${autoCount} 次自动压缩、连续第 ${count} 次低产出压缩已被中止。控制权已交回用户。`,
    "",
    `插件已写入 checkpoint：${checkpoint}`,
    "",
    causeText(session),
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

function allowReminderText(session, optionsNow) {
  const checkpoint = session.lastCheckpoint || "（未找到 checkpoint 路径，请运行 `bun bin/breaker.mjs checkpoints`）";
  return [
    `[compaction-breaker] 本会话仍在低产出压缩循环中：最近一次自动压缩回涨到原上下文的 ${ratioText(session.lastRefillRatio)}，连续第 ${session.churnStreak} 次。`,
    "",
    `这次压缩已放行（冷却期内的拦截额度已用完）。checkpoint：${checkpoint}`,
    "",
    "请先补齐 checkpoint：当前目标、已验证内容、下一步；然后停止整文件重读，命令输出控制在 200 行内。"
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
  if (!session) return { continue: true };

  const blockedAt = Number(session.blockedAt) || 0;
  const allowReminderAt = Number(session.allowReminderAt) || 0;
  let kind = "";
  if (blockedAt && !session.blockInjectedAt && now - blockedAt <= optionsNow.cooldownMinutes * 60 * 1000) {
    kind = "block";
  } else if (session.warnedAt && !session.warnInjectedAt && now - session.warnedAt <= optionsNow.windowMinutes * 60 * 1000) {
    kind = "warning";
  } else if (allowReminderAt && !session.allowReminderInjectedAt && now - allowReminderAt <= optionsNow.windowMinutes * 60 * 1000) {
    kind = "allowed";
  }
  if (!kind) return { continue: true };

  if (kind === "block") {
    session.blockInjectedAt = now;
  } else if (kind === "warning") {
    session.warnInjectedAt = now;
  } else {
    session.allowReminderInjectedAt = now;
  }
  session.lastSeenAt = now;
  saveState(dir, state);

  return {
    continue: true,
    hookSpecificOutput: {
      hookEventName,
      additionalContext:
        kind === "block"
          ? blockedText(session, optionsNow)
          : kind === "warning"
            ? warningText(session, optionsNow)
            : allowReminderText(session, optionsNow)
    }
  };
}
