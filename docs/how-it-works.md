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
| Codex `PreCompact` hook | 在 Codex 真正压缩前拿到 `trigger`，可以先警告，必要时中止这次压缩 | Codex 本地或远程压缩开始前 |

Codex 的 `compaction_trigger` 在 magpie 内部就被接管了（`codexCompact`），不会经过网关 hook 或 middleware。所以只装网关插件时：

- 插件看不到 Codex 发出压缩请求的那一刻；
- `enforce` 无法拒绝 Codex 的压缩；
- 插件只能在**下一次普通请求**里，通过对话历史中新出现的 `{"type":"compaction"}` 条目判断“刚刚压缩过”，退化为 `advisory`。

Codex 自己提供了更早的拦截点：`PreCompact`。本仓库带一个 Codex 插件清单（`.codex-plugin/plugin.json`）和 `codex-hooks.json`，由 magpie 导入后写进 `~/.codex/hooks.json`。实际写入的两条 hook 见 [安装、更新与回滚](install.md#写入了什么)。

## 一次触发窗口里发生什么

两个 hook 配合，先警告、再兜底阻断：

- 只看 `trigger === "auto"`；手动 `/compact` 永远不计数、不拦截；
- 同一 `session_id` 在 10 分钟内第 3 次自动压缩时，只写 warning checkpoint，输出 `{"continue":true,"systemMessage":"…"}`，这次压缩照常放行；
- 压缩完成后，Codex 触发 `SessionStart`（`source=compact`）；`bin/codex-sessionstart.cmd` 把一段收敛指令注入模型上下文：不要整文件重读、先填 checkpoint、减少大段输出、遇到决策点停下来问人；
- 如果警告后没有恢复，同一窗口内第 5 次自动压缩才输出 `{"continue":false,"stopReason":"…"}`，真正中止；
- 同一触发窗口只拦一次（`maxRejects=1`），之后 30 分钟冷却期内自动压缩放行，避免把会话永久卡死；
- 任何输入或状态异常都输出 `{"continue":true}`，失败时放行；
- 状态写进与网关插件相同的目录，key 带 `precompact:` 前缀，`bun bin/breaker.mjs status` 和 `reset` 都能看到。

“快速压缩”的判定见 [配置](configuration.md#快速压缩怎么判定)。

## 检测范围与限制

- 压缩通过提示词识别，而不是协议字段：agent 改文案后可能漏检。可用 `patterns` 补充。
- 通用 Responses 客户端的 `input` 中出现 `{"type":"compaction_trigger"}` 时直接判定为压缩；Codex 自己的请求走 magpie 内部压缩，见上文。
- Codex 压缩后，后续请求历史里会带 `{"type":"compaction",...}`。插件用它的 `id`/`encrypted_content` 指纹判断是否出现了新的压缩，第一次见到只记录不计数。
- 装了 Codex `PreCompact` hook 后，Codex 的自动压缩在发生前就会被计数；手动 `/compact` 由 matcher 和脚本双重排除。
- 标题生成请求会被排除，避免把“起标题”当成压缩。
- 只检查系统提示和最后一条用户消息，且通用正则只匹配开头 2000 字符，降低普通对话提到“总结”时的误报。
- 子 agent 请求也会被计数。如果某个 agent 大量派生 subagent，建议用 `ignoreAgents` 排除，或只用 `observe`。
- 所有失败都是 fail-open：hook 异常、状态文件损坏、middleware 异常都会放行请求。宁可漏拦，不阻断正常流量。

## 会话如何归并

网关插件优先用 magpie 的 `ctx.session`；没有时退化为 `agent:cwd`。后者会把同一 agent 在同一目录下的不同会话合并计数。如果你的客户端不提供 session id，请把阈值调保守一些，或只使用 `observe`/`advisory`。

Codex `PreCompact` hook 直接用输入里的 `session_id`，不经过 magpie，也不会退回 `agent:cwd`。

## 它不做什么

- 不计算 token，不判断上下文实际用了多少；
- 不改写、不删除对话内容；
- 不替 agent 写 checkpoint，只生成模板并要求 agent 填写；
- 不在异常时阻断请求。
