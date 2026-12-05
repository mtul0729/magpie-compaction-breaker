# 工作原理

## 为什么需要

压缩本身不是问题，连续压缩才是。典型失控长这样：

1. agent 读了太多大文件，上下文被填满；
2. 压缩后只做了两步，又满了；
3. 再压缩，再读同样的文件，再满；
4. 每轮真正推进的工作接近于零，token 和时间都花在摘要与重读上。

这时继续让它“再试一次”通常只会重复第 3 步。更有用的动作是停下来，把目标、已验证内容、排除项、下一步和“不要再整读哪些文件”写成 checkpoint，由人决定是否继续。

## 两层拦截

| 层 | 管什么 | 什么时候生效 |
| --- | --- | --- |
| magpie 网关插件 | 识别各 agent 的压缩提示词，计数、写 checkpoint；第 3 次警告并放行，第 5 次对压缩请求返回一次 `409` | 压缩请求经过 magpie 的 hook/middleware 时 |
| Codex hooks | `PreCompact` 在真正压缩前拿到 `trigger`，读取 usage ledger 判断“低产出压缩”，第一次警告，第二次且窗口内至少 3 次自动压缩时中止一次；`SessionStart` 和 `UserPromptSubmit` 把 checkpoint 指令送进模型上下文 | Codex 压缩前、压缩成功后，以及下一次用户消息 |

Codex 的 `compaction_trigger` 在 magpie 内部就被接管了（`codexCompact`），不会经过网关 hook 或 middleware。所以只装网关插件时：

- 插件看不到 Codex 发出压缩请求的那一刻；
- `enforce` 无法拒绝 Codex 的压缩；
- 插件只能在**下一次普通请求**里，通过对话历史中新出现的 `{"type":"compaction"}` 条目判断“刚刚压缩过”，退化为 `advisory`。

Codex 自己提供了更早的拦截点：`PreCompact`。本仓库带一个 Codex 插件清单（`.codex-plugin/plugin.json`）和 `codex-hooks.json`，由 magpie 导入后写进 `~/.codex/hooks.json`。实际写入的三条 hook 见 [安装、更新与回滚](install.md#写入了什么)。

## Codex 的判据：低产出压缩

完整的指标定义、警告与阻断条件、状态机和校准方法见 [干预判据设计](intervention-criteria.md)。下面只保留理解两层拦截所需的概要。

压缩的本质是拿历史换空间。一次压缩只有在它买到的空间足以支撑一段**新工作**时才有
意义。所以判据不能是“几分钟内压缩了几次”，也不能只是“压缩前后多少倍”：

- 只看次数，会把正常的长任务误判成抖动；
- 只看倍数，会漏掉“压缩只释放了 10%”这种机械性失败：`pre / post` 只有 1.1 倍，但
  下一次压缩几乎必然发生；
- 只看单次大读取，会把“一次合法的整文件读取”当成循环。

Codex hook 从 usage ledger 取每个普通请求的上下文总量，围绕一次压缩周期计算四个量：

| 量 | 定义 | 它回答的问题 |
| --- | --- | --- |
| `freedFraction` | `1 - post / previousPre` | 上一次压缩到底释放了多少上下文？ |
| `refillFraction` | `(pre - post) / pre` | 本次重建了工作窗口的多大比例？ |
| `refillTokens` / `minutes` | 绝对回涨和耗时 | 这次回涨是否值得警告，还是小窗口噪声？ |
| `requestsBetween` / `maxStepTokens` | 回涨跨了多少请求、最大单步贡献多少 | 回涨来自一次大输出，还是很多次小步重读？ |

`post` 是上一次压缩成功后第一条普通请求的上下文量，`pre` 是这次压缩前最后一条普通
请求的上下文量，`previousPre` 是上一次压缩前最后一条普通请求的上下文量。上下文量取
`in + cache_read + cache_write`；magpie 的 usage 记录中缓存读写不计入 `in`。压缩请求
自身、子 agent、标题生成等非普通请求不参与计算。

`refillFraction` 用 `pre` 而不是 `post` 作分母，因为 `pre` 就是这次压缩的触发点，接近
“工作窗口还剩多少”的真实上限。`1 - post / pre` 等于旧版倍数换算后的比例；但把
`freedFraction` 单独拿出来，才能区分“回涨快”和“压缩根本没释放空间”。

判定分两类，都算一次**低产出压缩**：

1. **快速回涨**：`refillTokens >= 20,000`、`refillFraction >= 50%`、距上次压缩
   `<= 10` 分钟。含义是 10 分钟内重建了半个以上工作窗口。
2. **压缩无效**：上一次压缩释放 `< 25%`，且 10 分钟内用不超过 `5` 个请求又回涨了
   至少 `20,000` tokens。含义是即使 agent 很克制，下一次压缩也会很快到来；根因是
   压缩本身没买到空间，继续压缩解决不了。

第一次低产出压缩只警告并写 checkpoint；第二次仍低产出，且同一窗口内自动压缩达到
`3` 次，才中止一次。单次大读取最多触发警告，不会单独导致阻断。

### 为什么这样分因

三种成因对应三种不同的补救动作，警告里会直接说出来：

| `cause` | 判据 | 该做什么 |
| --- | --- | --- |
| `oversized-output` | 单个请求贡献 `>= 60%` 的回涨，或周期内只有 `<= 2` 个请求 | 不要整文件重读；用 `rg -n -C`，限制命令输出 |
| `context-churn` | 回涨分散在多个请求 | 不要重新推导已有状态；先读 checkpoint，缩小搜索 |
| `ineffective-compaction` | 上一次压缩释放 `< 25%` | 换新会话或交给人；在同一会话里继续压缩买不到空间 |

数据来自 magpie 的 usage API：

```text
GET /v1/magpie/usage/requests?period=all&agent=codex&q=<session>&limit=500
```

它是本机只读接口。默认地址是 `http://127.0.0.1:3425`，超时 2 秒。

### 为什么需要多个独立信号

- **绝对增量**过滤掉小上下文里的高比例噪声；
- **工作窗口比例**把“回涨”换算成“压缩阈值又被填满了多少”，避免只盯 `post` 的大小；
- **压缩释放比例**识别“压缩本身无效”，这是倍数和频次都容易漏掉的失败；
- **回涨间隔**过滤掉间隔很久、已经做了大量工作的正常压缩；
- **请求数和最大单步**把“一次大读取”和“反复小步重读”分开，警告才能给出正确动作；
- **连续低产出 + 频次**过滤掉偶发：第一次只警告；第二次仍低产出，且窗口内已有至少
  3 次自动压缩，才认为它在重复“压缩 → 少量工作 → 再次填满”。

默认值来自上下文机制，不是对某一个真实会话的拟合：`20k` 是避免小窗口噪声的绝对
地板，`50%` 是“重建了半个工作窗口”，`10` 分钟是“还没买到多少新工作”，`25%` 是
“压缩释放的空间不足以支撑下一段工作”。样本仍然有限；先用 `observe` 观察自己的模型和
工作流，再调整这些值。

### 边界与误判

它不是分类器，不输出“抖动概率”；它是一组可解释的熔断规则。每一条都能从 usage
ledger 复算，误判时也能看出是哪个量越线。需要知道的边界：

- 依赖 usage ledger 的 token 字段。如果 provider 不返回 `cache_read` / `cache_write`，
  `post` 和 `pre` 会低估真实上下文，回涨比例也会偏小；此时应先用 `observe` 对照。
- 压缩行落盘晚于 `PreCompact`，或 usage API 暂时不可达时，hook 找不到基线就放行；
  它不会用次数猜一个阻断。
- 只统计主会话。大量依赖子 agent 的工作流，子 agent 的上下文不计入回涨；网关层的
  提示词计数仍能看到它们。
- 一次合法的大读取会触发 `oversized-output` 警告，但只有连续低产出且窗口内压缩频繁
  才会阻断；如果 agent 随后恢复做正常大小的请求，连续计数会清零。
- 阈值是机制推导的经验值，不是从真实会话拟合出的最优参数。不同模型窗口、不同工具
  输出习惯下，应该用 `observe` 校准 `minRefillTokens` 和 `minFreedFraction`。

## 一次触发窗口里发生什么

三条 hook 入口配合，先警告、再兜底阻断：

- 只看 `trigger === "auto"`；手动 `/compact` 永远不计数、不拦截；
- 第一次低产出压缩：写 warning checkpoint，输出 `{"continue":true,"systemMessage":"…"}`；
  这次压缩照常放行；
- `PreCompact` 的 `systemMessage` 只显示在界面上，不会进入模型上下文；
- 压缩成功完成后，Codex 会在下一次 turn 开始时执行 `SessionStart`（`source=compact`）；
  `bin/codex-sessionstart.cmd` 把一段收敛指令注入模型上下文：不要整文件重读、先填
  checkpoint、减少大段输出、遇到决策点停下来问人；
- 每次用户发消息时，`UserPromptSubmit` 检查同一个 warning 状态。若 `SessionStart`
  还没来得及注入，或压缩被中止所以根本没有 `SessionStart(compact)`，它会在这一轮把
  同样的收敛指令（被中止时是拦截原因和 checkpoint 路径）注入模型；warning 和 block
  各自只注入一次，早先的 warning 不会挡住阻断原因的注入；
- 如果警告后仍出现下一次低产出压缩，且同一 `10` 分钟窗口内自动压缩次数达到 `3`，
  `enforce` 模式输出 `{"continue":false,"stopReason":"…"}`，真正中止这一次；
- 被中止的尝试仍计入窗口内的自动压缩次数，因为它确实发生了；但它不会写入“已完成的
  压缩”基线，下一次分析仍以上一次真正完成的压缩为起点，避免用不存在的压缩行去算回涨；
- 同一触发窗口只拦一次（`maxRejects=1`），之后 `30` 分钟冷却期内自动压缩放行，
  避免把会话永久卡死；冷却期内每次放行的低产出压缩都写一条
  `codex-precompact-low-yield` 事件（`stage: "allowed-after-trip"`），便于在
  `status` / 事件流里区分“被忽略”与“按设计放行”；
- 阻断返回同时带 `stopReason` 和 `systemMessage`：前者触发 `TurnAborted`，后者让
  Codex 在界面里显示阻断原因和 checkpoint 路径，而不是只显示一条中断；
- 阻断原因会保留到真正注入模型或冷却期结束；即使中途出现一次正常压缩，下一次
  `UserPromptSubmit` 仍会把中止原因和 checkpoint 路径补进上下文，不会被静默清掉；
- 冷却期内每次放行也会排队一条短提醒：下一次 `UserPromptSubmit` 会把“仍在低产出
  压缩循环”、回涨倍数和 checkpoint 路径注入模型，播报一次后清除；
- `observe` / `advisory` 只记录 warning，不进入阻断冷却；只有 `enforce` 会写 blocked
  checkpoint 并占用一次阻断额度；
- 任何输入、状态或 usage API 异常都输出 `{"continue":true}`，失败时放行；
- 状态写进与网关插件相同的目录，key 带 `precompact:` 前缀，
  `bun bin/breaker.mjs status` 和 `reset` 都能看到。

网关插件仍使用自己的提示词计数判据（第 3 次警告、第 5 次阻断）；上面的 token 判据
只属于 Codex hooks。两套参数不要混用。

### 为什么需要第三条 hook

`PreCompact` 的 `systemMessage` 只进界面，不进模型上下文。`SessionStart(compact)` 又只在
压缩成功完成后才存在，而且 Codex 把它排到下一次 turn 开始时才执行；如果这次压缩被
`continue:false` 中止，就不会产生这个事件。

只靠这两条，就会出现“界面提示已经拦截，但模型下一轮完全不知道被拦过”的断层。
`UserPromptSubmit` 每次用户消息都会执行，不依赖压缩成功或进程重启，是补上这个断层的
模型可见入口。它只负责注入，不参与阻断，且任何异常都放行。

这里的“不依赖进程重启”说的是 hook 已经被 Codex 加载后的运行期行为。新增或修改
`~/.codex/hooks.json` 后，运行中的 Codex 不会热加载，仍然必须重启一次，并在 hooks
审查里信任新条目；否则 `UserPromptSubmit` 根本不会执行。

## 检测范围与限制

- 网关插件通过提示词识别压缩，而不是协议字段：agent 改文案后可能漏检。可用 `patterns` 补充。
- 通用 Responses 客户端的 `input` 中出现 `{"type":"compaction_trigger"}` 时直接判定为压缩；Codex 自己的请求走 magpie 内部压缩，见上文。
- Codex 压缩后，后续请求历史里会带 `{"type":"compaction",...}`。插件用它的 `id`/`encrypted_content` 指纹判断是否出现了新的压缩，第一次见到只记录不计数。
- 装了 Codex `PreCompact` hook 后，Codex 的自动压缩在发生前就会被计数；手动 `/compact` 由 matcher 和脚本双重排除。
- Codex 判据依赖 magpie usage ledger。usage API 不可达、记录还没落盘、找不到上一次压缩后的普通请求时，hook 只记录原因并放行，不会猜一个倍数。
- Codex 的 usage 查询按主会话过滤；子 agent 的调用不参与回涨计算。若你的工作流大量依赖子 agent，网关层的计数仍可能看到它们。
- 标题生成请求会被排除，避免把“起标题”当成压缩。
- 只检查系统提示和最后一条用户消息，且通用正则只匹配开头 2000 字符，降低普通对话提到“总结”时的误报。
- 子 agent 请求也会被计数。如果某个 agent 大量派生 subagent，建议用 `ignoreAgents` 排除，或只用 `observe`。
- 所有失败都是 fail-open：hook 异常、状态文件损坏、middleware 异常都会放行请求。宁可漏拦，不阻断正常流量。

## 会话如何归并

网关插件优先用 magpie 的 `ctx.session`；没有时退化为 `agent:cwd`。后者会把同一 agent 在同一目录下的不同会话合并计数。如果你的客户端不提供 session id，请把阈值调保守一些，或只使用 `observe`/`advisory`。

Codex `PreCompact` hook 直接用输入里的 `session_id`，不经过 magpie，也不会退回 `agent:cwd`。

## 它不做什么

- 网关插件不计算 token；Codex hooks 只从 magpie usage ledger 读取上下文量，不扫描对话正文；
- 不改写、不删除对话内容；
- 不替 agent 写 checkpoint，只生成模板并要求 agent 填写；
- 不在异常时阻断请求。
