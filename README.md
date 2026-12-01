# magpie-compaction-breaker

在 magpie 网关上检测“压缩抖动”（compaction thrashing）：同一个会话在没有足够新进展的情况下反复压缩上下文。默认会拒绝**一次**触发压缩的请求，把控制权交回给你；对无法拦截压缩的 agent（如 Codex）则降级为注入警告；也可以切到只观察。

它不计算 token，也不改写对话内容。它识别 agent 发出的压缩专用提示词（Claude Code、Codex、OpenCode、Pi、Gemini CLI、Qwen Code、Minis、Kimi Code、Alma、DeepSeek Harness），以及 Codex 的 `compaction_trigger`。

## 先读：Codex 的压缩拦不住

Codex 的 `compaction_trigger` 在 magpie 内部就被接管了（`codexCompact`），不会经过网关 hook 或 middleware。因此：

- 插件看不到 Codex 发出压缩请求的那一刻；
- `enforce` 无法拒绝 Codex 的压缩；
- 插件只能在**下一次普通请求**里，通过对话历史中新出现的 `{"type":"compaction"}` 条目判断“刚刚压缩过”。

所以 Codex 用户实际得到的是 `advisory` 行为：连续压缩会被计数、会写 checkpoint、会在下一轮注入警告，但不会在压缩发生前硬停。`enforce` 的硬停只对 Claude Code 等走 `/v1/messages` 的 agent 有效。

## 为什么需要

压缩本身不是问题，连续压缩才是。典型失控长这样：

1. agent 读了太多大文件，上下文被填满；
2. 压缩后只做了两步，又满了；
3. 再压缩，再读同样的文件，再满；
4. 每轮真正推进的工作接近于零，token 和时间都花在摘要与重读上。

这时继续让它“再试一次”通常只会重复第 3 步。更有用的动作是停下来，把目标、已验证内容、排除项、下一步和“不要再整读哪些文件”写成 checkpoint，由人决定是否继续。

## 安装

```bash
git clone https://github.com/mtul0729/magpie-compaction-breaker.git
cd magpie-compaction-breaker
magpie plugin add "$PWD"
magpie plugin on magpie-compaction-breaker
```

也可以直接把 GitHub 仓库交给 magpie：

```bash
magpie plugin add github:mtul0729/magpie-compaction-breaker
```

插件记录的是安装时的路径；移动目录后需要重新 `magpie plugin add`。

不写 options 时以 `enforce` 运行，但每个触发窗口最多只拒绝一次（`maxRejects=1`）。如果你想先确认不会误伤，可以显式设为 `observe` 跑一段时间，看 `breaker status` 里的记录符合预期后再恢复默认。

## 三种模式

| 模式 | 行为 | 风险 |
| --- | --- | --- |
| `enforce`（默认） | 触发时给该次压缩请求打标记，中间的 middleware 返回一次 `409`；超过 `maxRejects` 后自动放行 | 中；agent 会看到一次错误，需要人恢复或让它带着 checkpoint 重试 |
| `advisory` | 触发后在本会话后续请求的系统提示前注入一段“停下来写 checkpoint”的警告，不拒绝请求 | 低；会改系统提示，可能影响 prompt cache 并增加少量 token |
| `observe` | 只记录状态；达到阈值时写 checkpoint 和事件日志，不改请求 | 接近零；只多一次本地读写 |

默认就是 `enforce`。如果你还不确定阈值是否合适，可以临时切到 `observe` 验证一段时间，再回到 `advisory` 或 `enforce`。

## 参数

```bash
magpie plugin options magpie-compaction-breaker \
  '{"mode":"advisory","threshold":3,"minSecondsBetween":120,"minNormalTurns":1,"cooldownMinutes":30,"maxRejects":1}'
```

| 参数 | 默认 | 含义 |
| --- | --- | --- |
| `mode` | `enforce` | `observe` / `advisory` / `enforce` / `off` |
| `threshold` | `3` | 连续多少次“快速压缩”触发；最小为 2 |
| `minSecondsBetween` | `120` | 两次压缩间隔小于该秒数就算“快速” |
| `fastWindowMinutes` | `10` | “压缩后只做了很少工作就又压缩”的观察窗口；超出这个窗口不算抖动 |
| `minNormalTurns` | `1` | 两次压缩之间至少要有多少个不同的普通请求，否则算“快速” |
| `cooldownMinutes` | `30` | 触发后保持警告/阻断的时间 |
| `maxRejects` | `1` | 一个触发窗口内最多拒绝几次压缩；用它避免 agent 永久卡死 |
| `rejectStatus` | `409` | 拒绝时返回的 HTTP 状态码 |
| `detectCompactionItems` | `true` | 通过对话历史里新出现的 `compaction` 条目计数（Codex 压缩的唯一可见信号） |
| `patterns` | `[]` | 额外正则（字符串数组，忽略大小写），用于你自己 agent 的压缩提示词 |
| `captureQuery` | `false` | 是否把最后一条用户请求写进 checkpoint；默认不写，避免落盘隐私 |
| `dataDir` | 见下 | 覆盖状态目录 |
| `ignoreAgents` | `[]` | 完全忽略的 agent 名；这些 agent 不写状态、不计数、不注入 |

“快速压缩”的判定是：距上次压缩不足 `minSecondsBetween`，**或**距上次压缩不足 `fastWindowMinutes` 且期间不同的普通请求数少于 `minNormalTurns`。两者满足其一即计数；会话里的第一次压缩只算作连续计数的起点，不会单独触发。连续计数达到 `threshold` 就触发。

## 状态与 checkpoint

默认目录：

```text
$XDG_CONFIG_HOME/magpie/compaction-breaker/
```

没有设置 `XDG_CONFIG_HOME` 时是 `~/.config/magpie/compaction-breaker/`，与 magpie 自己的配置目录一致。也可以用 `dataDir` 参数覆盖。

里面有三样东西：

- `state.json`：每个会话的连续压缩计数、触发窗口、checkpoint 路径；
- `checkpoints/*.md`：触发时写下的 Markdown 模板，等待 agent 或你填写；
- `events.jsonl`：触发事件，超过 1 MiB 时轮转清空。

```bash
bun bin/breaker.mjs status
bun bin/breaker.mjs checkpoints
bun bin/breaker.mjs path
bun bin/breaker.mjs reset <session-id-or-substring>
bun bin/breaker.mjs reset --all
```

checkpoint 模板要求填写：

1. 一句话目标；
2. 已完成且已验证的内容，以及证明它的命令或测试；
3. 已排除、不要再试的方向；
4. 下一个具体动作；
5. 不允许再整读的文件，以及真正相关的小范围。

`enforce` 模式下，middleware 返回的错误正文也要求 agent 先写 checkpoint 再请求恢复。它无法替 agent 写文件，只能要求。

## 会话如何归并

优先用 magpie 的 `ctx.session`；没有时退化为 `agent:cwd`。后者会把同一 agent 在同一目录下的不同会话合并计数。如果你的客户端不提供 session id，请把阈值调保守一些，或只使用 `observe`/`advisory`。

## 检测范围与限制

- 压缩通过提示词识别，而不是协议字段：agent 改文案后可能漏检。可用 `patterns` 补充。
- 通用 Responses 客户端的 `input` 中出现 `{"type":"compaction_trigger"}` 时直接判定为压缩；Codex 自己的请求走 magpie 内部压缩，见上文。
- Codex 压缩后，后续请求历史里会带 `{"type":"compaction",...}`。插件用它的 `id`/`encrypted_content` 指纹判断是否出现了新的压缩，第一次见到只记录不计数。
- 标题生成请求会被排除，避免把“起标题”当成压缩。
- 只检查系统提示和最后一条用户消息，且通用正则只匹配开头 2000 字符，降低普通对话提到“总结”时的误报。
- 子 agent 请求也会被计数。如果某个 agent 大量派生 subagent，建议用 `ignoreAgents` 排除，或只用 `observe`。
- 所有失败都是 fail-open：hook 异常、状态文件损坏、middleware 异常都会放行请求。宁可漏拦，不阻断正常流量。

## 回滚

```bash
magpie plugin off magpie-compaction-breaker
magpie plugin rm magpie-compaction-breaker
```

状态目录不会自动删除：

```bash
rm -rf "${XDG_CONFIG_HOME:-$HOME/.config}/magpie/compaction-breaker"
```

## 风险判断

“写个插件做熔断，风险很低”只对 `observe` 成立。`advisory` 的风险主要是 prompt cache 失效和额外 token；`enforce` 会真实地拒绝一次压缩请求，agent 可能把它显示成错误，直到你恢复或 `maxRejects` 放行。默认是 `enforce`，但阈值（连续 3 次快速压缩）和 `maxRejects=1` 把影响限制在一个窗口内；如果误伤，先切到 `observe` 收集记录。对 Codex 而言 `enforce` 没有拦截点，实际效果等同于 `advisory`。

## 开发

```bash
git clone https://github.com/mtul0729/magpie-compaction-breaker.git
cd magpie-compaction-breaker
bun test
```

测试覆盖：各 agent 的压缩系统提示/用户提示、Codex `compaction_trigger` 与 `compaction` 条目指纹、标题排除、长文本远距离误报、长时间空闲后重新起算、三种模式的状态机、marker 注入/剥离、Responses 请求的拒绝，以及 `maxRejects` 后的自动放行。

## 许可证

[MIT](LICENSE)
