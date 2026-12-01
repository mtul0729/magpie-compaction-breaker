# 配置

## 模式

| 模式 | 行为 | 风险 |
| --- | --- | --- |
| `enforce`（默认） | 网关侧第 3 次快速压缩写 warning checkpoint 并注入警告、不拦截；第 5 次才给该次压缩请求打标记，middleware 返回一次 `409`。Codex 侧第 3 次只警告并注入收敛指令，第 5 次才返回一次 `continue:false` | 中；agent 会看到一次错误，需要人恢复或让它带着 checkpoint 重试 |
| `advisory` | 第 3 次起在本会话请求的系统提示前注入警告和收敛提示，第 5 次改注入阻断提示，但从不拒绝请求 | 低；会改系统提示，可能影响 prompt cache 并增加少量 token |
| `observe` | 只记录状态；达到警告/阻断阈值时写对应 checkpoint 和事件日志，不改请求 | 接近零；只多一次本地读写 |
| `off` | 不处理请求，也不推进状态 | 无 |

默认就是 `enforce`。网关插件和 Codex hook 各自读取自己的模式：网关用 `magpie plugin options`，Codex hook 用 `COMPACTION_BREAKER_CODEX_MODE`。如果你还不确定阈值是否合适，可以先把两边都切到 `observe` 验证一段时间，再回到 `advisory` 或 `enforce`。

## 网关插件参数

```bash
magpie plugin options magpie-compaction-breaker \
  '{"mode":"enforce","warnThreshold":3,"blockThreshold":5,"warnGraceMinutes":10,"minSecondsBetween":120,"minNormalTurns":1,"cooldownMinutes":30,"maxRejects":1}'
```

| 参数 | 默认 | 含义 |
| --- | --- | --- |
| `mode` | `enforce` | `observe` / `advisory` / `enforce` / `off` |
| `warnThreshold` | `3` | 连续多少次“快速压缩”发出警告；最小为 2。旧的 `threshold` 仍可作为它的别名 |
| `blockThreshold` | `5` | 警告后连续多少次“快速压缩”真正阻断一次；不得小于警告线 |
| `warnGraceMinutes` | `10` | 警告的有效期；超过后没有继续越线就清除警告状态，下一次越线重新警告而不是直接阻断 |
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

### 快速压缩怎么判定

距上次压缩不足 `minSecondsBetween`，**或**距上次压缩不足 `fastWindowMinutes` 且期间不同的普通请求数少于 `minNormalTurns`。两者满足其一即计数；会话里的第一次压缩只算作连续计数的起点，不会单独触发。连续计数达到 `warnThreshold` 先警告；警告未过期且继续达到 `blockThreshold` 才阻断一次。

## Codex hook 环境变量

Codex hooks 不经过 magpie，读不到上面的 `magpie plugin options`，用自己的环境变量。
`PreCompact`、`SessionStart` 和 `UserPromptSubmit` 读取同一组变量：

| 变量 | 默认 | 含义 |
| --- | --- | --- |
| `COMPACTION_BREAKER_CODEX_MODE` | `enforce` | `enforce` / `advisory` / `observe` / `off`；`observe` 记录状态和 checkpoint，不中止压缩 |
| `COMPACTION_BREAKER_WARN_THRESHOLD` | `3` | 窗口内第几次自动压缩发出警告并放行；最小为 2 |
| `COMPACTION_BREAKER_BLOCK_THRESHOLD` | `5` | 警告后，窗口内第几次自动压缩真正中止；不得小于警告线 |
| `COMPACTION_BREAKER_WARN_GRACE_MINUTES` | `10` | 警告的有效期；超过后没有再次越线就清除警告状态 |
| `COMPACTION_BREAKER_WINDOW_MINUTES` | `10` | 计数窗口 |
| `COMPACTION_BREAKER_COOLDOWN_MINUTES` | `30` | 触发后多久内不再重复拦截 |
| `COMPACTION_BREAKER_MAX_REJECTS` | `1` | 一个触发窗口最多中止几次压缩 |
| `COMPACTION_BREAKER_BUN` | 自动查找 | 指定 hook 用的 bun 可执行文件，优先于 magpie 自带的 Bun 和 PATH |
| `COMPACTION_BREAKER_DATA_DIR` | 同网关插件 | 覆盖状态目录 |

## 状态与 checkpoint

默认目录：

```text
$XDG_CONFIG_HOME/magpie/compaction-breaker/
```

没有设置 `XDG_CONFIG_HOME` 时是 `~/.config/magpie/compaction-breaker/`，与 magpie 自己的配置目录一致。也可以用 `dataDir` 参数覆盖。

里面有三样东西：

- `state.json`：每个会话的连续压缩计数（Codex hook 记录自动压缩时间戳）、触发窗口、checkpoint 路径；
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

checkpoint 的内容用用户使用的语言写，保持简短、可执行。

`enforce` 模式下，middleware 返回的错误正文会说明“警告后仍未恢复”，并要求 agent 先写 checkpoint 再请求恢复。它无法替 agent 写文件，只能要求。

## 风险判断

“写个插件做熔断，风险很低”只对 `observe` 成立。`advisory` 的风险主要是 prompt cache 失效和额外 token；`enforce` 会真实地拒绝一次压缩请求，agent 可能把它显示成错误，直到你恢复或 `maxRejects` 放行。

默认是 `enforce`，但两层都不是第一次越线就硬停：网关侧第 3 次只注入警告、第 5 次才 `409` 一次；Codex 侧第 3 次只警告并放行，`SessionStart` 或 `UserPromptSubmit` 把收敛指令注入 agent，同一窗口到第 5 次才中止。`maxRejects=1` 把实际影响限制在一次。

如果误伤，先切到 `observe` 收集记录。只装网关插件时，Codex 的 `enforce` 没有拦截点，实际效果等同于 `advisory`；装了三条 Codex hook 后才会先警告、再中止一次自动压缩，并在中止后的下一条用户消息里把 checkpoint 要求送进模型。
