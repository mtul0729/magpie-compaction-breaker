# 压缩干预判据设计：Codex 的警告与阻断

本文讨论 Codex `PreCompact` hook 的 token 判据：什么时候放行、什么时候警告、警告必须说什么、什么时候阻断。网关插件的“第 3 次警告、第 5 次拒绝”是另一套提示词计数判据，两者不要混用；区别见文末。

## 目标与范围

这套判据要回答的不是“这个会话是不是在抖动”，而是三个连续的问题：

1. 这一次自动压缩是不是低产出？
2. 如果是，应该只警告，还是阻断？
3. 如果要警告，警告必须让 agent 知道什么、下一步做什么？

它不是分类器，不输出“抖动概率”，也不试图判断所有上下文问题。它只识别一种可以机械复算的失败：压缩没有买到多少空间，随后又很快被重新填满；当这种低产出压缩连续发生时，才考虑阻断。

设计目标按优先级排列：

- **先判断压缩有没有买到空间**，再判断发生得频不频繁；
- **多信号交叉**，任何单一信号都不足以独立升级干预；
- **先警告、后可恢复**，agent 还有机会自己收敛；
- **默认只真正阻断一次**，避免把会话永久卡死；
- **失败开放**，宁可漏拦，不误伤正常流量；
- **可解释、可复算**，每个结论都能从 usage ledger 重算。

## 为什么不能只看次数或倍数

只看一个维度，都会在真实工作流里遇到反例：

| 单一判据 | 它漏掉或误伤的情况 |
| --- | --- |
| 窗口内压缩了几次 | 正常的长任务也可能在 10 分钟内压缩多次；次数本身不说明每次压缩有没有推进工作 |
| `pre / post` 的倍数 | 上一次压缩只释放了 10% 时，倍数接近 `1.1x`，看起来“不频繁”，但下一次压缩几乎是机械性必然 |
| 压缩间隔时间 | 间隔短可能只是任务密集；间隔长也可能是一次失败的大读取之后没有恢复 |
| 单次大读取 | 一次合法的整文件读取会制造很大的回涨，但它可能只是必要的调查，不是循环 |
| 绝对 token 增量 | 小上下文里的高比例回涨会被漏掉；大上下文里的正常波动又会被误判 |

所以判据的核心不是“压缩了几次”，而是一个更接近上下文机制的问题：

> 这次压缩买到的空间，够不够支撑一段新工作？上一次压缩又到底买到了多少？

次数、间隔和倍数仍然有用，但它们只作为门槛或辅助，不是结论本身。

## 几个容易混淆的问题

**“10 分钟内压缩 3 次”本身算抖动吗？**

不算。`3` 只是 `frequencyThreshold` 的门槛；还必须同时出现连续低产出（`churnStreak >= blockThreshold`），并且已经警告过。正常长任务即使压缩 3 次，只要每次释放了足够空间、回涨不快，就不会进入 `suspicious`。

**为什么不直接用 `pre / post` 倍数？**

倍数没有“工作窗口还剩多少”的概念。压缩只释放 10% 时，`pre / post` 可能只有 `1.1x`，但下一次压缩几乎是必然；反过来，大窗口里的 `6x` 也可能只是正常的长任务。`freedFraction` 回答“上一次压缩释放了多少”，`refillFraction` 回答“这次又重建了窗口的多少”，两者不能互相替代。

**只看两次压缩之间的数据可靠吗？**

不是只看“间隔”。一个周期使用了 `previousPre -> post -> pre` 三段账，另外还结合窗口内的自动压缩尝试历史、周期内的请求数和最大单步贡献。usage API 不可达、记录未落盘或找不到基线时，判据直接 fail-open。样本不够时应该先用 `observe`，不要把默认值当成统计结论。

**这些阈值是怎么来的？**

机制推导加经验默认值，不是对某个真实会话的拟合。`20k` 是绝对噪声地板，`50%` 是“重建了半个窗口”，`10 分钟` 是“还没买到多少新工作”的时间尺度，`25%` 是“压缩释放的空间不足以支撑下一段工作”。它们需要在具体模型和工作流上校准。

**为什么先警告再阻断？**

警告是给 agent 的调整机会，不是单纯的提示。如果下一个周期恢复正常，`churnStreak` 和警告状态会清零；只有连续低产出、已经警告过，并且窗口内自动压缩频次达标，才中止一次。这样避免第一次误判就硬停。

**警告是不是“还没到阻断”的过渡状态？**

不是。警告是独立的干预级别，目标不是“先记一笔”，而是改变 agent 接下来的工作方式：停止整文件重读、先填 checkpoint、缩小搜索范围、遇到决策点停下来问人。阻断只是警告无效后的兜底。

## 一次压缩周期如何建模

把一次压缩看成两个时间点之间的账：

```text
previousPre
    │
    │  上一次压缩
    ▼
  post ── 普通请求 1 ── 普通请求 2 ── ... ── pre
                                                │
                                                │  本次压缩
                                                ▼
```

| 符号 | 定义 | 回答的问题 |
| --- | --- | --- |
| `previousPre` | 上一次压缩前最后一条普通请求的上下文量 | 上一次压缩前窗口有多满？ |
| `post` | 上一次压缩成功后第一条普通请求的上下文量 | 压缩后实际剩下多少空间？ |
| `pre` | 本次压缩前最后一条普通请求的上下文量 | 这次压缩被什么触发？ |
| `refillTokens` | `max(0, pre - post)` | 这个周期又填回了多少 token？ |
| `refillFraction` | `refillTokens / pre` | 这个周期重建了工作窗口的多大比例？ |
| `ratio` | `pre / post` | 回涨到压缩后基线的几倍；只用于展示 |
| `freedFraction` | `clamp(1 - post / previousPre, 0, 1)` | 上一次压缩释放了多少上下文？ |
| `minutes` | 当前 `PreCompact` 距匹配到的上一次压缩行的时间 | 这次回涨用了多久？ |
| `requestsBetween` | 周期内普通请求条数 | 回涨跨了多少步？ |
| `maxStepTokens` | 相邻普通请求之间最大的 token 增量 | 是不是某一次读取贡献了大部分回涨？ |
| `dominantStepShare` | `maxStepTokens / refillTokens`，上限为 1 | 最大单步占回涨的比例 |

两个比例的分母不同，这是有意的：

- `refillFraction` 用 `pre` 作分母，因为 `pre` 是这次压缩的触发点，接近工作窗口的真实上限；“重建了半个窗口”比“是 `post` 的几倍”更接近实际压力。
- `freedFraction` 用 `previousPre` 作分母，因为要回答的是“上一次压缩把多满的窗口压到了多小”。如果 `post` 仍然接近 `previousPre`，说明压缩没有买到多少空间。

`ratio = pre / post` 只用于人读警告和 checkpoint，不参与判定。它和 `refillFraction` 不是同一个量：`ratio = 6x` 可能对应 `refillFraction = 83%`，也可能对应完全不同的窗口大小。不要把两者混用。

## 数据来源与样本过滤

数据来自 magpie 的本机只读 usage API：

```text
GET /v1/magpie/usage/requests?period=all&agent=codex&q=<session>&limit=500
```

默认地址是 `http://127.0.0.1:3425`，默认超时 2 秒。查询按 `session` 过滤，最多取 500 行。

### token 总量

每一行的上下文量按下面的方式计算：

```text
in + cache_read + cache_write
```

magpie 的 usage 记录中，缓存读写不计入 `in`；如果只取 `in`，会严重低估真实上下文。

### 哪些行参与计算

**压缩行**：

- `compaction === true`，或 `kind === "compact"`；
- 排除 `subagent`；
- `session_role` 只能是 `main` 或 `unknown`。

**普通行**：

- 不是压缩行；
- `kind` 为空或 `"chat"`；
- `session_role` 为 `main` 或 `unknown`；
- 不是 `subagent`；
- 时间可解析，且 token 总量大于 0。

标题生成、子 agent 和其他非普通请求不参与回涨计算。

### 匹配上一次压缩

`PreCompact` 发生时，usage ledger 里对应的压缩行可能还没有落盘。为了容忍这个延迟，匹配允许：

```text
压缩行时间 - previousAt ∈ [-60 秒, +15 分钟]
```

同时要求压缩行不晚于当前 `now`。在候选行里取时间距离最近的一条。找不到就按“未知”处理并放行，不用次数猜一个结论。

## 判据：两类低产出压缩

以下两类都算一次 **低产出压缩**（`suspicious`）：

### 1. 快速回涨（fast）

```text
refillTokens    >= minRefillTokens
refillFraction  >= minRefillFraction
minutes         <= windowMinutes
```

默认：`minRefillTokens = 20000`、`minRefillFraction = 0.5`、`windowMinutes = 10`。

含义：10 分钟内把工作窗口重建了至少一半。绝对 token 下限用来过滤小窗口里的高比例噪声；比例下限用来过滤“虽然涨了不少，但相对窗口不算多”的情况。

### 2. 压缩无效（stalled）

```text
freedFraction   !== null
freedFraction   <  minFreedFraction
refillTokens    >= minRefillTokens
requestsBetween <= maxRequests
minutes         <= windowMinutes
```

默认：`minFreedFraction = 0.25`、`maxRequests = 5`。

含义：上一次压缩释放不到 25%，而这次只用不超过 5 个请求就回涨了至少 20k tokens。即使 agent 很克制，下一次压缩也会很快到来；根因是上一次压缩本身没有买到空间，继续在同一会话里压缩解决不了。

`stalled` 不要求 `refillFraction >= 0.5`。这是它和 `fast` 的关键区别：回涨比例可以不高，但只要“释放得少 + 很快又涨回来”，就已经是机械性失败。

### 合并

```text
suspicious = fast || stalled
```

`minRefillTokens` 同时约束两类判据，避免把很小的上下文波动当成抖动。

## 成因分类与补救动作

成因分类不增加阻断条件，只决定警告里应该建议 agent 做什么。优先级是 `stalled` 高于 `fast`：

| `cause` | 条件 | 含义 | 建议动作 |
| --- | --- | --- | --- |
| `ineffective-compaction` | `stalled` | 上一次压缩释放的空间太少，继续压缩也买不到多少可用上下文 | 填 checkpoint，换新会话或交给人；不要在同一会话里继续硬推 |
| `oversized-output` | `fast` 且（`requestsBetween <= 2` 或 `dominantStepShare >= 0.6`） | 回涨主要来自一次或两次大输出 | 不要整文件重读；用 `rg -n -C` 只读相关片段，单次命令输出控制在 200 行以内 |
| `context-churn` | 其他 `fast` | 回涨分散在多个请求里，agent 在反复重建已有状态 | 不要重新推导已有状态；先读 checkpoint，缩小搜索范围 |

如果 `fast` 和 `stalled` 同时成立，归因为 `ineffective-compaction`，因为这是更根本的问题：换一种读法也解决不了“压缩没有释放空间”。

## 干预分级：何时警告，警告说什么

判据的输出不是一个布尔值，而是三个干预等级：

| 等级 | 含义 | 对 agent 的影响 |
| --- | --- | --- |
| 放行（none） | 没有足够证据认为这次压缩低产出 | 不写 checkpoint，不注入，不改变工作方式 |
| 警告（warn） | 这次压缩低产出，但还不满足阻断条件 | 写 warning checkpoint，并在模型可见的位置注入收敛指令 |
| 阻断（block） | 已经警告过，连续低产出，且窗口内自动压缩频次达标 | 中止这一次自动压缩，把控制权交回用户 |

警告不是阻断的附属品。它有自己的触发条件、内容结构和送达路径。

### 什么时候警告

```text
不是 off
没有处于 tripUntil 冷却期
suspicious === true
当前没有有效警告（warnedAt === 0）
churnStreak >= warnThreshold
```

默认 `warnThreshold = 1`，但第一次自动压缩通常没有上一次基线，所以实际最常见的是“第一次可分析的低产出压缩”触发警告。手动 `/compact` 永远不警告、不计数。

警告后如果下一个周期恢复正常，`churnStreak` 和警告状态会清零；如果一直低产出，才进入阻断条件。警告还有 `warnGraceMinutes` 有效期，过期后重新警告，而不是拿一个旧警告直接阻断。

### 什么时候阻断

```text
mode === "enforce"
没有处于 tripUntil 冷却期
suspicious === true
已经警告过（warnedAt !== 0）
churnStreak >= blockThreshold
attemptTimes.length >= frequencyThreshold
```

默认 `blockThreshold = 2`、`frequencyThreshold = 3`。三个条件缺一不可：

- 连续低产出，排除偶发；
- 已经警告过，给过 agent 调整机会；
- 窗口内确实有足够多的自动压缩尝试，排除“只有两次孤立事件”。

注意 `frequencyThreshold` 统计的是 `attemptTimes`，不是 `compactionTimes`。被中止的尝试也计入频次，因为它确实发生了一次压缩尝试。

### 警告必须说什么

警告的内容是判据的一部分，不是随便写一句“请收敛”。它至少要包含：

1. **事实**：`cause`、本次回涨的 `ratio` / `refillFraction` / `refillTokens` / `minutes` / `requestsBetween`，以及上一次压缩释放的 `freedFraction`；
2. **判断**：这是低产出压缩，不是普通的长任务；
3. **原因对应的动作**：
   - `ineffective-compaction`：换新会话或交给人，不要在同一会话里继续硬压；
   - `oversized-output`：不要整文件重读，用 `rg -n -C`，限制单次命令输出；
   - `context-churn`：不要重新推导已有状态，先读 checkpoint，缩小搜索；
4. **checkpoint 路径和动作**：warning 只要求“如果任务在继续，补一行当前目标 + 下一步”，并明确允许新任务在尚无状态可存时忽略；block 才要求完整五项；
5. **升级条件**：当前是 warning，什么情况下会变成 block；
6. **决策边界**：如果下一步需要决策、计划冲突或超出边界，停下来问用户。

内容是给人看还是给模型看，要分开：

- `PreCompact` 的 `systemMessage` 只显示在界面上，不能假设模型看到了；
- 真正进入模型上下文的是 `SessionStart(compact)` 或 `UserPromptSubmit` 注入的 `additionalContext`；
- `observe` 只写状态和 checkpoint，不注入；`advisory` 注入警告但永不阻断；`enforce` 注入警告，并在条件满足时阻断。

当前警告文案由确定性模板生成，保证数字、路径和动作可复算。外部 agent 改写警告的边界见 [RFC：离线 review 与外部 agent 分析接口](rfc/0001-review-and-explain-interface.md)。

## 从越线到干预：状态机

下面只说明执行顺序；精确的警告和阻断条件见上一节。

`bin/codex-precompact.mjs` 为每个会话维护两组时间：

- `attemptTimes`：窗口内所有自动压缩**尝试**，包括后来被中止的尝试；
- `compactionTimes`：窗口内**未被本插件中止**的自动压缩尝试，用作下一次分析的基线。

这里故意把“尝试”和“基线”分开。被中止的压缩没有真正完成，不应该成为下一次回涨计算的起点；但它确实发生了，所以仍然占用窗口内的自动压缩频次。

### 一次 `PreCompact` 的处理顺序

1. 手动 `/compact` 直接放行，不计数、不拦截；`mode=off` 直接放行。
2. 清理窗口外的 `attemptTimes` 和 `compactionTimes`。
3. `previousAt` 取 `compactionTimes` 的最后一项，也就是上一次未被中止的自动压缩。
4. 把当前尝试加入 `attemptTimes`。
5. 如果存在 `previousAt`，查询 usage ledger 并调用 `analyzeRefill`。
6. 如果分析结果 `suspicious`，`churnStreak += 1`；如果不是，清零 `churnStreak`，同时清除 warning/block 状态。
7. 如果满足警告条件，写 warning checkpoint，返回 `continue: true`，这次压缩照常进行。
8. 如果满足阻断条件，写 blocked checkpoint，设置 `tripUntil`，返回 `continue: false`，中止这一次尝试。
9. 被中止的尝试只进入 `attemptTimes`，不进入 `compactionTimes`。
10. 未被中止的尝试进入 `compactionTimes`，成为下一次分析的基线。

第 8 步里，“触发阻断的那一次尝试本身”就是被中止的那一次，并消耗 `maxRejects` 的一次额度。默认 `maxRejects = 1`，所以冷却期内下一次自动压缩会放行。

### 冷却、警告有效期与恢复

- 阻断后 `tripUntil = now + cooldownMinutes`，默认 30 分钟；
- 冷却期内最多中止 `maxRejects` 次，默认 1 次；额度用完后，后续自动压缩放行；
- 冷却结束后清除 `tripUntil`、`rejects`、警告和连续计数；
- 警告有 `warnGraceMinutes` 有效期，默认 10 分钟；超过有效期没有再次越线，就清除警告和 `churnStreak`，下次重新警告，而不是直接阻断；
- 任一周期分析为“不 suspicious”时，立即清零 `churnStreak` 和警告状态。这是“agent 已恢复”的信号。

### 决策表

| 条件 | 结果 |
| --- | --- |
| 非 `auto`（手动 `/compact`） | 放行，不计数 |
| `mode = off` | 放行，不处理 |
| 没有上一次基线 | 记录为基线，放行 |
| usage API 不可达、坏数据、找不到基线 | 记录 `lastUsageReason`，放行 |
| 分析结果不 `suspicious` | 清零连续计数和警告，放行 |
| `suspicious` 且还没有有效警告 | 写 warning checkpoint，放行 |
| `suspicious` 且已警告、`churnStreak` 和频次达标、`enforce` | 中止一次 |
| 冷却期内且 `rejects < maxRejects` | 中止一次（只有 `enforce` 会进入此状态） |
| 冷却期内且额度已用完 | 放行 |
| 其他情况 | 放行 |

这张表里没有任何一条会“仅凭压缩次数”直接阻断。次数只出现在 `frequencyThreshold` 这个门槛里，必须同时有低产出证据。

## 阈值与默认值

Codex hook 读取自己的环境变量，不读取网关插件的 `magpie plugin options`。

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `COMPACTION_BREAKER_CODEX_MODE` | `enforce` | `enforce` / `advisory` / `observe` / `off` |
| `COMPACTION_BREAKER_WARN_THRESHOLD` | `1` | 连续第几次低产出压缩发出警告；最小 1 |
| `COMPACTION_BREAKER_BLOCK_THRESHOLD` | `2` | 连续第几次低产出压缩允许阻断；代码保证大于警告线 |
| `COMPACTION_BREAKER_FREQUENCY_THRESHOLD` | `3` | 窗口内至少多少次自动压缩尝试才允许阻断；最小 2 |
| `COMPACTION_BREAKER_MIN_REFILL_TOKENS` | `20000` | 两类判据共用的绝对回涨下限 |
| `COMPACTION_BREAKER_MIN_REFILL_FRACTION` | `0.5` | 快速回涨要求重建的工作窗口比例下限 |
| `COMPACTION_BREAKER_MIN_FREED_FRACTION` | `0.25` | 上一次压缩至少释放多少空间；低于它算“压缩无效” |
| `COMPACTION_BREAKER_MAX_REQUESTS_BETWEEN` | `5` | 判断“压缩无效”时，周期内允许的最大普通请求数 |
| `COMPACTION_BREAKER_WINDOW_MINUTES` | `10` | 计数和分析窗口；最小 1 |
| `COMPACTION_BREAKER_WARN_GRACE_MINUTES` | `10` | 警告有效期；最小 0 |
| `COMPACTION_BREAKER_COOLDOWN_MINUTES` | `30` | 阻断后的冷却时间；最小 0 |
| `COMPACTION_BREAKER_MAX_REJECTS` | `1` | 一个触发窗口最多中止几次；最小 0 |
| `COMPACTION_BREAKER_MAGPIE_URL` | `http://127.0.0.1:3425` | usage API 地址 |
| `COMPACTION_BREAKER_USAGE_TIMEOUT_MS` | `2000` | usage API 超时；按不可达处理并放行 |
| `COMPACTION_BREAKER_REFILL_RATIO` | 未设置 | 旧版别名；按 `1 - 1/ratio` 换算，`MIN_REFILL_FRACTION` 优先 |

默认值的含义：

- `20000`：绝对地板，避免 5k 上下的小窗口因为比例高而反复报警；
- `50%`：重建了半个工作窗口，已经不是一次普通读取；
- `10 分钟`：还没买到多少新工作的时间尺度；它不声称“5 分钟内压缩三次就一定是抖动”；
- `25%`：压缩释放不到四分之一，下一次压缩很可能是机械性重复；
- `5 个请求`：超过 5 个请求通常说明这个周期做了不少工作，不再按“压缩无效”处理；
- `2 / 3`：警告和阻断分离，且要求窗口内至少三次自动压缩尝试；
- `30 分钟 / 1 次`：限制实际影响范围，给会话恢复的机会。

这些值是机制推导加经验默认值，不是从某一个真实会话拟合出的统计最优参数。不同模型窗口、不同 provider 的 token 字段和不同工具输出习惯下，应该先用 `observe` 校准。

参数之间还有几条硬约束：

- `blockThreshold` 被强制为至少 `warnThreshold + 1`；
- `frequencyThreshold` 最小为 2；
- 两个比例都被夹在 `[0, 1]`；
- `maxRejects` 最小为 0，默认 1；
- 所有时间窗口最小为 1 分钟，警告有效期和冷却时间可以为 0。

## 警告与阻断如何送到模型

`PreCompact` 返回的 `systemMessage` 只显示在界面上，**不会进入模型上下文**。真正让 agent 看到 checkpoint 要求的是另外两个入口：

- `SessionStart(source=compact)`：压缩成功完成后，在下一次 turn 开始时通过 `hookSpecificOutput.additionalContext` 注入收敛指令；
- `UserPromptSubmit`：每次用户发消息时检查同一个 warning 状态。压缩被中止、没有产生 `SessionStart(compact)` 时，由它在下一轮兜底注入。

去重和时效：

- warning 和 block 各自只注入一次；
- 早先的 warning 不会挡住后面的阻断通知；
- warning 注入只在 `warnedAt` 后的 `windowMinutes` 内有效；
- block 注入只在阻断后的 `cooldownMinutes` 内有效；
- `SessionStart` 和 `UserPromptSubmit` 任一方先注入，另一方不会重复注入。

不同模式的行为：

| 模式 | 写状态/checkpoint | 注入模型上下文 | 真正中止 |
| --- | --- | --- | --- |
| `enforce` | 是 | 是 | 满足条件时一次 |
| `advisory` | 是 | 是 | 否 |
| `observe` | 是 | 否 | 否 |
| `off` | 否 | 否 | 否 |

`observe` 仍会在 `PreCompact` 的界面消息里看到警告说明（其中会写明 `enforce` 模式下本应中止），但 `injectWarning` 会直接返回，不会把内容送进模型。新增或修改 hook 后，运行中的 Codex 不会热加载，必须重启并在 hooks 审查里重新信任。

## 失败模式与误判边界

这套判据有明确的适用边界，使用时需要知道：

1. **依赖 usage ledger 的 token 字段。** 如果 provider 不返回 `cache_read` / `cache_write`，`post` 和 `pre` 会低估真实上下文，回涨比例也会偏小；这时应先用 `observe` 对照。
2. **压缩行可能延迟落盘。** 匹配窗口是 `[-60 秒, +15 分钟]`；找不到就 fail-open，不会猜一个倍数。
3. **只统计主会话。** 子 agent 的上下文不参与回涨计算；如果工作流大量依赖子 agent，网关层的提示词计数仍可能看到它们。
4. **一次合法的大读取会触发警告。** 它最多是 `oversized-output` 警告；如果下一个周期恢复正常，`churnStreak` 会清零，不会阻断。
5. **`freedFraction` 可能未知。** 找不到上一次压缩前的普通请求时为 `null`，`stalled` 不会成立，只能依赖 `fast`。
6. **基线是“未被中止的尝试”，不是“已确认完成”。** 如果这次放行后压缩本身失败，ledger 里可能没有对应的压缩行，下一次分析会 fail-open 或匹配到相邻行。这是有意的保守处理。
7. **`minutes` 是距匹配到的压缩行的时间**，不是严格的“距上一次 `PreCompact` 调用”的时间；匹配偏差会导致分析失败或偏移。
8. **阈值不是统计结论。** 它不会自动适应模型窗口；需要按自己的模型和工具习惯校准。
9. **`ratio` 不是判据。** 警告里的 `6.0x` 只是展示；真正参与判定的是 `refillFraction` 和 `freedFraction`。
10. **`fastRefills` 是旧状态迁移字段。** 当前连续计数使用 `churnStreak`，不要用旧字段解释新行为。

它明确不做的事：

- 不扫描对话正文；
- 不改写或删除对话；
- 不替 agent 写 checkpoint；
- 不在异常时阻断；
- 不声称能检测所有抖动。

## 示例

### 例 1：快速回涨，成因是 context churn

```text
previousPre = 118,000
post        =  20,000
pre         = 120,000
minutes     =       4
requests    =       6
maxStep     =  20,000
```

计算：

```text
freedFraction  = 1 - 20,000 / 118,000  ≈ 83%
refillTokens   = 120,000 - 20,000      = 100,000
refillFraction = 100,000 / 120,000     ≈ 83%
ratio          = 120,000 / 20,000      = 6.0x
dominantShare  = 20,000 / 100,000      = 20%
```

`fast` 成立：回涨 100k、重建 83%、4 分钟内完成。请求数为 6，且最大单步只占 20%，所以归因为 `context-churn`，不是一次大读取。第一次只警告；如果下一次仍低产出，且窗口内自动压缩达到 3 次，才会阻断。

### 例 2：压缩无效，应该换会话

```text
previousPre = 150,000
post        = 130,000
pre         = 155,000
minutes     =       3
requests    =       4
```

计算：

```text
freedFraction  = 1 - 130,000 / 150,000 ≈ 13%
refillTokens   = 155,000 - 130,000     = 25,000
refillFraction = 25,000 / 155,000      ≈ 16%
ratio          = 155,000 / 130,000     ≈ 1.19x
```

`fast` 不成立（16% < 50%），但 `stalled` 成立：释放 13% < 25%，回涨 25k >= 20k，4 个请求 <= 5，3 分钟 <= 10。归因为 `ineffective-compaction`。警告应建议换新会话或交给人，而不是继续在同一会话里压缩。

### 例 3：一次大读取，但后续恢复

```text
周期 1：post = 10,000 -> pre = 90,000，一个请求贡献 80,000
周期 2：post = 30,000 -> pre = 40,000，回涨只有 10,000
```

周期 1 的 `fast` 成立，且 `requestsBetween = 1`，归因为 `oversized-output`，只警告。周期 2 的 `refillTokens = 10,000` 小于绝对下限 20,000，不是 `suspicious`；`churnStreak` 清零，警告状态清除，不会因为一次大读取就阻断。

### 例 4：正常的长任务

```text
previousPre = 120,000
post        =  20,000
pre         = 100,000
minutes     =      40
requests    =      30
```

回涨比例很高，但 `minutes = 40 > 10`，`fast` 不成立；`freedFraction` 约 83%，也不满足 `stalled`。这属于“做了大量工作之后自然再次填满”，不警告。

## 如何校准

第一次使用不要直接依赖默认阈值：

1. 设 `COMPACTION_BREAKER_CODEX_MODE=observe`，运行一段时间；
2. 用 `bun bin/breaker.mjs status` 查看每个会话的 `churnStreak`、`lastRefillFraction`、`lastFreedFraction`、`lastUsageReason`；
3. 从 `events.jsonl` 找到 warning/block 事件，用 usage ledger 重算一次；
4. 再决定是否切到 `advisory`，最后才切 `enforce`。

可以直接查询某个会话的原始数据：

```bash
curl 'http://127.0.0.1:3425/v1/magpie/usage/requests?period=all&agent=codex&q=<session>&limit=500'
```

调整方向：

- **警告太多，但都是合法大读取**：提高 `MIN_REFILL_TOKENS` 或 `MIN_REFILL_FRACTION`；
- **漏掉“压缩释放很少”的会话**：提高 `MIN_FREED_FRACTION`，让更多低释放周期落入 `stalled`；
- **阻断太早**：提高 `BLOCK_THRESHOLD` 或 `FREQUENCY_THRESHOLD`，或先回到 `advisory`；
- **小窗口噪声太多**：提高 `MIN_REFILL_TOKENS`，不要只调低比例；
- **长任务被误判**：缩短 `WINDOW_MINUTES`，或提高 `FREQUENCY_THRESHOLD`；
- **不确定 provider 是否返回缓存 token**：保持 `observe`，先对比 `in` 与 `in + cache_read + cache_write` 的差距。

校准的原则是：先让判据在你的工作流里“可解释”，再追求更早拦截。不要为了让某个真实会话触发而反向拟合阈值。

## 与网关层旧判据的区别

| 维度 | 网关插件 | Codex `PreCompact` hook |
| --- | --- | --- |
| 信号 | 压缩提示词/协议条目的计数 | usage ledger 的 token 机制 |
| 首次警告 | 第 3 次快速压缩 | 第一次低产出压缩 |
| 阻断 | 第 5 次，返回一次 `409` | 第二次连续低产出 + 窗口内至少 3 次自动压缩尝试 |
| 手动压缩 | 由提示词匹配排除 | 直接按 `trigger` 排除 |
| 作用范围 | 经过 magpie 的所有 agent | Codex 的 `PreCompact` |
| 失败行为 | fail-open | fail-open |

网关插件的默认参数是：`warnThreshold=3`、`blockThreshold=5`、`minSecondsBetween=120`、`fastWindowMinutes=10`、`minNormalTurns=1`、`cooldownMinutes=30`、`maxRejects=1`、`rejectStatus=409`。这套参数和本文的 Codex token 判据是两套独立配置，不要互相套用。

只装网关插件时，Codex 的 `compaction_trigger` 在 magpie 内部被接管，插件看不到压缩请求的那一刻，`enforce` 无法真正拒绝，只能退化为事后观测。只有 Codex hooks 能在 `PreCompact` 前中止。

## 实现位置与测试

| 文件 | 职责 |
| --- | --- |
| `bin/codex-precompact.mjs` | 状态机、警告/阻断决策、checkpoint 写入 |
| `lib/magpieUsage.mjs` | usage API 查询、行过滤、周期指标计算 |
| `lib/codexWarning.mjs` | `SessionStart` / `UserPromptSubmit` 的上下文注入与去重 |
| `bin/codex-sessionstart.mjs` | 压缩成功后的注入入口 |
| `bin/codex-promptsubmit.mjs` | 用户消息时的兜底注入入口 |
| `test/magpieUsage.test.mjs` | token 求和、行过滤、快速回涨、压缩无效、成因归因 |
| `test/codex-precompact.test.mjs` | 警告/阻断顺序、频次门槛、基线分离、fail-open、手动压缩、observe |
| `test/codex-promptsubmit.test.mjs` | 注入时机和去重 |
| `test/codex-sessionstart.test.mjs` | `SessionStart` 注入 |

常用验证命令：

```bash
bun test test/magpieUsage.test.mjs test/codex-precompact.test.mjs
bun test
```

## 开放问题

这些问题不影响当前实现，但会影响下一版判据：

- **跨模型窗口校准**：当前不硬编码模型上下文上限，用绝对值和比例组合。若 magpie 能稳定提供每个模型的有效窗口，可以把 `refillFraction` 进一步归一化。
- **provider token 字段差异**：不是所有 provider 都返回 `cache_read` / `cache_write`；缺少时如何估计真实上下文，需要更多样本。
- **子 agent 工作流**：当前只分析主会话。子 agent 大量并行时，主会话的回涨可能被低估，也可能被网关层重复计数。
- **压缩是否真的完成**：当前把“未被中止的尝试”当作下一次基线；如果能从 ledger 确认完成状态，基线可以更精确。
- **阈值自适应**：目前是固定默认值加人工校准；在没有足够样本前，不建议做自动学习，否则容易把异常会话当成正常。
