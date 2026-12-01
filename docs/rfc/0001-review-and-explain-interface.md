# RFC 0001：离线 review 与外部 agent 分析接口

- 状态：Draft
- 日期：2026-12-02
- 范围：`magpie-compaction-breaker`
- 相关：[压缩干预判据设计](../intervention-criteria.md)
- 决策：待定

## 摘要

本 RFC 把 review 和 explain 定义为**插件与外部 agent 之间的接口**，而不是插件内置的 LLM 功能。

插件只做三件事：

1. 采集并导出可分析的证据（review bundle）；
2. 接收并校验外部 agent 的产物（review、explain、未来的 policy proposal）；
3. 确定性地判断“数据是否足够、是否该提醒复盘”。

插件不调用 LLM API，不读取 provider key，不新增外部网络请求。LLM 由用户选择的 agent 提供；agent 可以是 Codex、Claude Code、Gemini CLI 或其他任何能读文件、写 JSON 的工具。

review 和 explain 都不参与 `PreCompact` 的放行/警告/阻断决策。阻断主路径仍然是确定性、可复算、失败开放的。

## 动机

当前实现已经能回答“这次压缩是不是低产出”，但还有两个明显的人工成本：

- 触发后，人需要自己翻 `events.jsonl`、`state.json` 和 usage ledger，才能理解“为什么是这次”；
- 警告文案是统一模板，能给出正确动作，但不一定贴合当前任务、当前文件和当前失败模式。

LLM 适合做“把已有事实解释清楚”，不适合做“在 10 秒 hook 里决定要不要硬停”。把分析放到外部 agent，还能避免插件承担 API key、provider 兼容、模型版本和供应链风险。

## 目标

- 让插件以稳定 schema 导出 review 所需的证据；
- 让任何外部 agent 都能读取 bundle、写回结构化 review；
- 让插件能校验 review/explain 的事实、范围和新鲜度；
- 让“数据够了”成为确定性判断，并能以低侵入方式提醒；
- 保持 `PreCompact` 的确定性、低延迟和 fail-open；
- 默认不把代码、transcript 或路径发给任何模型；
- 插件不新增运行时依赖，不内置 LLM 客户端。

## 非目标

- 不让插件调用 LLM API；
- 不让插件配置 provider、模型路由或 API key；
- 不让 LLM 判断 `suspicious`；
- 不让 LLM 决定 `continue:false`；
- 不让 LLM 替代 `analyzeRefill` 的 token 计算；
- 不让外部产物自动修改策略；
- 不在本 RFC 中实现阈值自适应；只预留 proposal 接口；
- 不默认读取 transcript。

## 当前约束

设计必须建立在这些现有事实之上：

- `PreCompact` hook 的超时是 10 秒（`codex-hooks.json:10`）；
- `PreCompact` 的 `systemMessage` 只显示在界面上，不进入模型上下文；
- 模型真正看到的是 `SessionStart(compact)` 或 `UserPromptSubmit` 注入的 `hookSpecificOutput.additionalContext`（`lib/codexWarning.mjs:123`）；
- 当前警告和阻断文案由确定性模板生成（`bin/codex-precompact.mjs:196`、`lib/codexWarning.mjs:82`）；
- 状态是每个会话的 JSON，事件是 `events.jsonl`，checkpoint 是 Markdown；
- `events.jsonl` 超过 1 MiB 会清空（`lib/store.mjs:152`），`state.json` 按 7 天 / 500 会话裁剪（`lib/store.mjs:37`）；
- 现有判据只读 usage ledger，不读 transcript；
- 插件唯一的网络访问是本地 magpie usage API；
- 任何异常都必须 fail-open。

### 数据积累问题

当前的 `events.jsonl` 和 `state.json` 是运行状态，不是分析账本：

- `events.jsonl` 会在 1 MiB 时清空，无法支撑跨月复盘；
- `state.json` 会裁剪旧会话，无法回答“过去 30 天警告命中率是多少”；
- 文件轮转后，用文件偏移做 watermark 会失效。

所以在实现 review 之前，必须先增加一个耐久的聚合账本。

## 提案

### A. 数据层：history ledger

新增 `history/YYYY-MM.jsonl`，每次自动压缩、警告、阻断和恢复信号记一行紧凑记录：

```json
{
  "seq": 123,
  "at": "2026-12-02T10:00:00.000Z",
  "event": "codex-precompact-warn",
  "agent": "codex",
  "model": "gpt-5",
  "sessionHash": "ab12cd34ef56",
  "repoHash": "9988aabbccdd",
  "cause": "context-churn",
  "policyVersion": 1,
  "metrics": {
    "refillRatio": 6.0,
    "refillFraction": 0.83,
    "refillTokens": 100000,
    "minutes": 4,
    "requestsBetween": 6,
    "freedFraction": 0.83
  },
  "decision": "warn"
}
```

约束：

- `seq` 是持久单调计数器，不能使用文件偏移；
- 保留 180 天，按月分文件，单文件有大小上限；
- 默认不记录 transcript，不记录完整命令输出；
- 路径、用户名、token、cookie 和凭证字段在写入前脱敏；
- `events.jsonl` 继续作为当前调试日志，history 只服务分析。

### B. review bundle：只读分析包

新增命令：

```bash
breaker review status [--json]
breaker review export [--since <iso>] [--session <id>] [--out <path>]
breaker review summary [--bundle <path>]
```

`review export` 输出一个只读 bundle：

```json
{
  "schemaVersion": 1,
  "bundleId": "3f2a1c9b7d40",
  "bundleHash": "sha256:...",
  "generatedAt": "2026-12-02T10:05:00.000Z",
  "throughSeq": 1234,
  "policyVersion": 1,
  "window": {
    "from": "2026-11-01T00:00:00.000Z",
    "to": "2026-12-02T10:05:00.000Z"
  },
  "counts": {
    "sessions": 12,
    "autoCompactions": 52,
    "warnings": 9,
    "blocks": 2
  },
  "events": [],
  "checkpoints": [],
  "redaction": {
    "applied": ["home", "user", "tokens", "cookies"],
    "home": "<HOME>"
  }
}
```

规则：

- 先给聚合计数，再给经过采样的原始事件；bundle 有大小上限（建议 2 MiB）；
- 默认包含 checkpoint 的脱敏文本，因为它是复盘的关键证据；
- 默认不包含 transcript；需要时显式 `--include-transcript`，Phase 1 不实现；
- 事件和 checkpoint 使用稳定排序，便于复算和快照测试；
- `bundleHash` 覆盖除 `bundleHash` 自身和 `generatedAt` 之外的全部字段；
- `throughSeq` 表示 bundle 覆盖到的事件序号，用于判断新鲜度。

### C. review：外部 agent 写回

工作流：

1. 人、skill 或 agent 运行 `breaker review status --json`；
2. 如果 `due`，运行 `breaker review export --out review-bundle.json`；
3. 外部 agent 读取 bundle，生成 `review.json`；
4. 运行 `breaker review submit review.json --bundle review-bundle.json`。

`review.json` 结构：

```json
{
  "schemaVersion": 1,
  "bundleId": "3f2a1c9b7d40",
  "bundleHash": "sha256:...",
  "throughSeq": 1234,
  "author": {
    "agent": "codex",
    "model": "gpt-5"
  },
  "generatedAt": "2026-12-02T10:10:00.000Z",
  "summary": "一句话结论",
  "findings": [
    {
      "claim": "这次警告后 agent 继续整文件读取",
      "evidence": ["event:1228", "event:1231"],
      "confidence": "high"
    }
  ],
  "recommendations": [
    {
      "action": "在 AGENTS.md 中加入 rg -n -C 的读取约束",
      "reason": "三次警告都落在 oversized-output",
      "scope": "repo"
    }
  ],
  "unknowns": ["缺少 transcript，无法判断 agent 是否真的读了 checkpoint"],
  "markdown": "人类可读的完整复盘"
}
```

`review submit` 的校验：

- `bundleHash` 与 bundle 文件一致；
- `bundleId`、`throughSeq` 与 bundle 一致；
- schema 合法，`confidence` 只能是 `high` / `medium` / `low`；
- `findings[].evidence` 必须能在 bundle 中找到对应事件或 checkpoint；
- `markdown` 有长度上限；
- 不执行 `markdown` 或任何字段里的命令；
- 接受旧 bundle，但记录 `throughSeq`；如果之后又积累了新事件，due 不会被完全清除。

`review submit` 的副作用：

- 写入 `reviews/<timestamp>-<bundleId>.json` 和同名的 `.md`；
- 更新 `review-state.json` 的 `lastReviewedAt` / `lastReviewedSeq`；
- 清除 `lastReviewedSeq` 之前的 pending 计数；
- 不修改策略，不修改 hook 行为。

没有外部 agent 时，`breaker review summary` 用确定性模板生成同样的章节；它可以作为 `author: deterministic` 的 review 提交。LLM 是增强，不是前提。

建议的 review 章节：

1. **触发摘要**：时间、会话、`cause`、warn/block、是否仍在冷却期；
2. **证据**：`refillFraction`、`refillTokens`、`minutes`、`requestsBetween`、`maxStepTokens`、`freedFraction`；
3. **最可能发生了什么**：只根据证据推断，明确标注“未知”；
4. **为什么这算低产出**：对应 `fast` 或 `stalled`；
5. **下一步**：换会话、缩小读取范围、补 checkpoint，还是交给人；
6. **不要再整读的文件**：只能来自 checkpoint 或显式 transcript；
7. **不确定性**：缺哪些数据、哪些结论不能从 ledger 得出。

### D. explain：外部 agent 写回，插件校验

`explain` 不是第二个判据，也不是阻断前的第二次判断。它只改写**已经由确定性规则得出的**警告文本。

Phase 2 才实现，默认关闭。配置：

```text
COMPACTION_BREAKER_EXPLAIN=off | on
```

外部 agent 生成 `explain.json`：

```json
{
  "schemaVersion": 1,
  "bundleHash": "sha256:...",
  "eventId": "1231",
  "text": "改写后的警告",
  "usedFacts": ["refillFraction", "minutes", "checkpointPath"]
}
```

写回命令：

```bash
breaker explain set <session> --file explain.json --bundle review-bundle.json
```

硬性校验：

- `bundleHash` 与当前 bundle 一致；
- `eventId` 必须对应本次 warning/block 事件；
- `text` 必须包含输入中的关键数字和 checkpoint 路径；
- 不得出现输入中没有的 token 数、文件路径、命令或“已验证”结论；
- 不得声称已经阻断，除非当前事件确实是 block；
- 长度上限建议 1200 字符；
- 语言跟随用户语言；
- 不通过校验就拒绝写入，并返回具体原因，不回退到自动重试。

通过校验后，插件把结果写入 session state：

```text
explainText       改写后的文本
explainAt         生成时间
explainSource     "external" | "deterministic"
explainHash       输入事实的哈希
```

`SessionStart` / `UserPromptSubmit` 只有在 `explainHash` 与当前事件匹配时才使用 `explainText`，否则回退到现有 `warningText` / `blockedText`。

`PreCompact`、`SessionStart`、`UserPromptSubmit` 都不调用 LLM，不等待外部 agent。

### E. due：什么时候提醒复盘

提醒是确定性计算，不需要 LLM。状态放在 `review-state.json`：

```json
{
  "schemaVersion": 1,
  "lastReviewedAt": "2026-11-20T08:00:00.000Z",
  "lastReviewedSeq": 1100,
  "lastNotifiedAt": "2026-11-28T09:00:00.000Z",
  "currentSeq": 1234
}
```

`due` 的判定：

```text
pending = lastReviewedSeq 之后的事件

due =
  pending.blocks >= 1
  OR (
    pending.sessions >= 3
    AND (
      pending.autoCompactions >= 50
      OR pending.warnings >= 10
      OR daysSince(lastReviewedAt) >= 14
    )
  )
```

解释：

- 一次真实阻断就值得复盘，不要求跨会话样本；
- 普通 review 至少覆盖 3 个会话，避免单个会话的偶然性；
- 50 次自动压缩 / 10 次警告 / 14 天是初始值，应该用真实数据校准；
- review due 不等于“可以调阈值”；阈值变更需要更大样本和单独 RFC。

提醒渠道按侵入性从低到高：

1. `breaker status` 打一行：

   ```text
   review: due (4 sessions, 12 compactions, 3 warnings, 1 block since 2026-11-20)
   ```

2. `breaker review status --json` 提供机器可读的 `due`、`reasons` 和建议命令；
3. 写入 `review-due.json` marker，供 agent/skill 在会话开始或长任务前检查；
4. magpie UI 有状态位时显示 badge；
5. 默认不注入模型上下文。复盘提醒不是任务上下文，每次注入都在花 token，还可能干扰当前任务。

去重：

- `lastNotifiedAt` 控制提醒频率，建议 24 小时最多一次；
- `review submit` 成功后才清除 due；
- 如果提交的 review 只覆盖到旧 `throughSeq`，新的 pending 仍然会让 due 保持为真。

“适时”需要一个检查点。建议由 skill 或 `AGENTS.md` 约定：会话开始、接手长任务前、或每完成一个阶段时运行一次 `breaker review status --json`。插件本身不常驻，不主动弹窗。

### F. 信任边界与未来 policy proposal

外部 agent 的产物一律视为不可信输入：

- 只接受结构化字段，不执行命令；
- 校验 schema、范围、证据引用和 bundle 新鲜度；
- 记录 `author.agent` / `author.model`，但不把作者当作事实来源；
- review 可以引用 checkpoint，但不能把 checkpoint 里的话当成“已验证”；
- explain 不能改变判据，只能改变叙述。

未来的阈值 proposal 使用独立结构：

```json
{
  "schemaVersion": 1,
  "bundleHash": "sha256:...",
  "throughSeq": 1234,
  "scope": { "repoHash": "9988aabbccdd" },
  "changes": [
    { "key": "warnThreshold", "from": 1, "to": 2 }
  ],
  "evidence": { "sessions": 42, "autoCompactions": 130 },
  "expectedEffect": { "warningsPer100Compactions": 12 },
  "risks": ["样本主要来自单一仓库"],
  "confidence": "medium"
}
```

规则：

- `breaker policy validate` 只校验，不生效；
- `breaker policy apply --yes` 必须由人执行；
- `blockThreshold`、`cooldownMinutes`、`maxRejects` 只允许人工修改；
- 应用时写入新 `policyVersion`，保留 `previous` 以支持回滚；
- policy proposal 必须覆盖到当前 `throughSeq` 附近，过旧直接拒绝；
- 第一版只允许 `warnThreshold` / `frequencyThreshold` 这类低风险项。

这部分属于 Phase 3，不在本 RFC 的第一版实现范围内。

## 隐私与安全

- 插件不读取、不存储任何 LLM API key；
- 插件不新增外部网络调用；现有的本地 magpie usage API 不变；
- bundle 默认只包含指标、事件和脱敏 checkpoint；
- transcript 必须显式开启，Phase 1 不实现；
- 发送前去掉 home 目录、用户名、token、cookie、密钥和明显的凭证字段；
- review/explain 落盘时也不写入密钥或完整 prompt；
- 外部 agent 的 prompt injection 防护由 agent 自己负责，但插件保证：
  - bundle 字段只作为数据；
  - 插件不执行任何外部产物里的命令；
  - 插件不相信外部产物中的“已完成/已验证”声明。

最重要的约束：**外部产物不能改变判据，只能改变叙述或提出待批准的 policy 变更。**

## 评估与验收

Phase 1 的验收条件：

- `review status` 的 due 计算有确定性测试；
- `review export` 的 bundle 有 golden snapshot，字段和排序稳定；
- `review submit` 能拒绝 bundleHash 不匹配、schema 非法、证据引用不存在的输入；
- 旧 bundle 提交后，新事件仍能让 due 保持为真；
- `review summary` 在没有外部 agent 时也能产出完整章节；
- 现有 86 个确定性测试不受影响；
- 插件没有新增 LLM/provider/API key 代码路径；
- 不出现凭证或 transcript 意外落盘。

Phase 2 的验收条件：

- `explain set` 能拒绝事实不匹配、事件不匹配、长度超限的输入；
- 校验失败时，注入路径继续使用确定性文案；
- `COMPACTION_BREAKER_EXPLAIN=off` 时完全不读取 `explainText`；
- `PreCompact` / `SessionStart` / `UserPromptSubmit` 不发起任何 LLM 调用。

建议用一个真实会话跑完整流程：export → 外部 agent 写 review → submit → `review status` 变为 not due。

## 实施阶段

### Phase 0：本 RFC

只讨论接口和边界，不写代码。

### Phase 1：history + review 接口

- 增加 `history/YYYY-MM.jsonl` 和持久 `seq`；
- 增加 `breaker review status`；
- 增加 `breaker review export`；
- 增加 `breaker review summary`（确定性模板）；
- 增加 `breaker review submit` 和 `reviews/` 存储；
- 写一份给外部 agent 看的 bundle/review schema 文档；
- 不修改 hook，不修改判据。

### Phase 2：explain 写回

- 增加 `COMPACTION_BREAKER_EXPLAIN=off|on`；
- 增加 `breaker explain set`；
- 增加事实校验和 `explainHash` 匹配；
- 默认关闭；
- 校验失败静默回退确定性文案。

### Phase 3：policy proposal（可选，另开 RFC）

- 增加 `breaker policy validate`；
- 增加 `breaker policy apply --yes`；
- 增加 policy version、rollback 和 shadow 评估；
- 仍不自动应用；block 相关阈值永远人工批准。

### 不计划做

- 插件内置 LLM 客户端；
- 插件读取 provider key；
- 插件在 hook 里同步调用 LLM；
- LLM 直接返回 `continue:false`；
- LLM 覆盖 `analyzeRefill` 的 token 结论；
- 没有校验的外部文案直接注入模型；
- 自动应用阈值 proposal。

## 备选方案

### 插件内置 LLM 适配层

不推荐。需要 API key、provider 兼容、超时和成本控制，还会把模型版本和供应链风险带进插件。分析是低频操作，交给外部 agent 更合适。

### 只做确定性模板

成本最低，行为最稳定，但复盘仍需人工翻日志，跨事件综合能力弱。确定性 `review summary` 应该长期保留，作为没有外部 agent 时的 fallback。

### MCP 作为主接口

不推荐把 MCP 作为唯一契约。先稳定 CLI + JSON 文件，MCP 只做薄包装；否则每个宿主都要重新实现一套协议。

### LLM 作为判据

不推荐。延迟、非确定性、隐私、prompt injection、测试困难，而且当前机械判据已经能解释大部分失败。

## 开放问题

1. `history` 保留 90 天还是 180 天？按月分文件是否足够？
2. bundle 采样多少原始事件？聚合计数是否足以支撑大多数复盘？
3. `review submit` 是否需要人确认，还是允许 agent 直接提交并标记作者？
4. `reviews/` 是否要纳入 Git，还是只留在本地数据目录？
5. `explain` 的用户语言如何检测：显式配置、最近用户消息，还是 checkpoint 语言？
6. due 的 50 / 10 / 14 天初始值是否需要按仓库、模型分层？
7. 是否提供一个可选的 MCP wrapper，还是只保留 CLI？
8. schema 升级时，旧 bundle 是否必须可读？保留几个版本？

## 决策请求

建议先批准 **Phase 1**：history ledger + `review status/export/summary/submit`，零 LLM 依赖，不修改 hook 和判据。

`explain` 暂缓到 Phase 2，并保持默认关闭。

`policy proposal` 留到 Phase 3，另开 RFC；在真实 review 数据证明阈值需要调整之前，不做自动或半自动的阈值自适应。

明确不采用“插件内置 LLM 客户端”的方案。
