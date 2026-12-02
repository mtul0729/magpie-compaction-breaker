# 配置

## 模式

| 模式 | 行为 | 风险 |
| --- | --- | --- |
| `enforce`（默认） | 网关侧第 3 次快速压缩写 warning checkpoint 并注入警告、不拦截；第 5 次才给该次压缩请求打标记，middleware 返回一次 `409`。Codex 侧第一次低产出压缩警告，下一次仍低产出且窗口内至少 3 次自动压缩时返回一次 `continue:false` | 中；agent 会看到一次错误，需要人恢复或让它带着 checkpoint 重试 |
| `advisory` | 网关侧第 3 次起注入警告和收敛提示，第 5 次改注入阻断提示，但从不拒绝请求。Codex 侧只记录 warning，不进入阻断冷却 | 低；会改系统提示，可能影响 prompt cache 并增加少量 token |
| `observe` | 只记录状态；达到警告/阻断判据时写 warning checkpoint 和事件日志，不改请求 | 接近零；只多一次本地读写 |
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

### 网关插件的“快速压缩”怎么判定

距上次压缩不足 `minSecondsBetween`，**或**距上次压缩不足 `fastWindowMinutes` 且期间不同的普通请求数少于 `minNormalTurns`。两者满足其一即计数；会话里的第一次压缩只算作连续计数的起点，不会单独触发。连续计数达到 `warnThreshold` 先警告；警告未过期且继续达到 `blockThreshold` 才阻断一次。

### Codex 的“低产出压缩”怎么判定

完整的警告/阻断判据、状态机和校准方法见 [干预判据设计](intervention-criteria.md)。

Codex `PreCompact` 不靠提示词计数，而是读取 magpie usage ledger 中上一次压缩后的
普通请求，围绕一个压缩周期计算：

- `post`：上一次压缩成功后第一条普通请求的 `in + cache_read + cache_write`；
- `pre`：本次压缩前最后一条普通请求的同一总量；
- `previousPre`：上一次压缩前最后一条普通请求的同一总量；
- `refill = pre - post`，`refillFraction = refill / pre`；
- `freedFraction = 1 - post / previousPre`；
- `minutes = 本次 PreCompact - 上次自动压缩`；
- `requestsBetween`：这个周期里有多少条普通请求；
- `maxStepTokens`：相邻两条普通请求之间最大的 token 增量。

以下两类都算一次“低产出压缩”：

| 类型 | 判据 | 含义 |
| --- | --- | --- |
| 快速回涨 | `refill >= 20000`、`refillFraction >= 0.5`、`minutes <= 10` | 10 分钟内重建了半个以上工作窗口 |
| 压缩无效 | `freedFraction < 0.25`、`refill >= 20000`、`requestsBetween <= 5`、`minutes <= 10` | 上一次压缩没释放多少空间，下一次压缩是机械性必然 |

`refillFraction` 用 `pre` 作分母，而不是 `post`。`pre` 是这次压缩的触发点，接近工作
窗口的真实上限；`1 - post / pre` 与旧版倍数等价，但把 `freedFraction` 单独计算，才能
识别“压缩本身无效”。

第一次低产出压缩只写 warning checkpoint 并放行。第二次仍低产出，且同一窗口内自动
压缩次数达到 `frequencyThreshold`（默认 `3`）时，`enforce` 才中止一次。单次大读取
最多触发警告，不会单独导致阻断。

警告会带一个 `cause`：

- `oversized-output`：单请求贡献 `>= 60%` 的回涨，或周期内只有 `<= 2` 个请求；
- `context-churn`：回涨分散在多个请求；
- `ineffective-compaction`：上一次压缩释放 `< 25%`。

## Codex hook 环境变量

Codex hooks 不经过 magpie，读不到上面的 `magpie plugin options`，用自己的环境变量。
`PreCompact`、`SessionStart` 和 `UserPromptSubmit` 读取同一组变量：

| 变量 | 默认 | 含义 |
| --- | --- | --- |
| `COMPACTION_BREAKER_CODEX_MODE` | `enforce` | `enforce` / `advisory` / `observe` / `off`；`observe` 记录状态和 checkpoint，不中止压缩 |
| `COMPACTION_BREAKER_WARN_THRESHOLD` | `1` | 连续第几次低产出压缩发出警告并放行；最小为 1 |
| `COMPACTION_BREAKER_BLOCK_THRESHOLD` | `2` | 警告后，连续第几次低产出压缩真正中止；必须大于警告线 |
| `COMPACTION_BREAKER_FREQUENCY_THRESHOLD` | `3` | 同一窗口内至少多少次自动压缩才允许阻断；它和低产出压缩必须同时成立 |
| `COMPACTION_BREAKER_MIN_REFILL_FRACTION` | `0.5` | 本次重建的工作窗口比例下限 |
| `COMPACTION_BREAKER_MIN_REFILL_TOKENS` | `20000` | 压缩前后上下文的最小绝对增量，过滤小窗口噪声 |
| `COMPACTION_BREAKER_MIN_FREED_FRACTION` | `0.25` | 上一次压缩至少要释放多少上下文，低于它算“压缩无效” |
| `COMPACTION_BREAKER_MAX_REQUESTS_BETWEEN` | `5` | 判断“压缩无效”时，周期内允许的最大普通请求数；再多说明做了不少工作 |
| `COMPACTION_BREAKER_REFILL_RATIO` | 未设置 | 旧版别名；设置后按 `1 - 1/ratio` 换算，`MIN_REFILL_FRACTION` 优先 |
| `COMPACTION_BREAKER_WARN_GRACE_MINUTES` | `10` | 警告的有效期；超过后没有再次越线就清除警告状态 |
| `COMPACTION_BREAKER_WINDOW_MINUTES` | `10` | 计数窗口 |
| `COMPACTION_BREAKER_COOLDOWN_MINUTES` | `30` | 触发后多久内不再重复拦截 |
| `COMPACTION_BREAKER_MAX_REJECTS` | `1` | 一个触发窗口最多中止几次压缩 |
| `COMPACTION_BREAKER_MAGPIE_URL` | `http://127.0.0.1:3425` | magpie usage API 的 origin；只用于读取本机 usage ledger |
| `COMPACTION_BREAKER_USAGE_TIMEOUT_MS` | `2000` | usage API 超时；超时按不可达处理并放行 |
| `COMPACTION_BREAKER_BUN` | 自动查找 | 指定 hook 用的 bun 可执行文件，优先于 magpie 自带的 Bun 和 PATH |
| `COMPACTION_BREAKER_DATA_DIR` | 同网关插件 | 覆盖状态目录 |

usage API 不可达、返回坏数据、找不到上一次压缩后的基线时，Codex hook 只把原因写进
状态和 checkpoint 字段，然后放行；它不会用压缩次数单独猜一个阻断。

## 状态与 checkpoint

默认目录：

```text
$XDG_CONFIG_HOME/magpie/compaction-breaker/
```

没有设置 `XDG_CONFIG_HOME` 时是 `~/.config/magpie/compaction-breaker/`，与 magpie 自己的配置目录一致。也可以用 `dataDir` 参数覆盖。

里面有三样东西：

- `state.json`：每个会话的连续压缩计数（Codex hook 记录自动压缩时间戳）、触发窗口、checkpoint 路径、写入该会话的插件版本；
- `checkpoints/*.md`：触发时写下的 Markdown 模板，等待 agent 或你填写；
- `events.jsonl`：触发事件，每条都带 `pluginVersion`，超过 1 MiB 时轮转清空。

`state.json` 顶层也有 `pluginVersion`，表示最后一次写入的插件版本。`pluginVersion` 运行时从 `package.json` 读取；早期版本写下的记录没有该字段，`status` 中显示为 `v-`。

```bash
bun bin/breaker.mjs status [--json]
bun bin/breaker.mjs checkpoints [--json]
bun bin/breaker.mjs events [--session <id>] [--since <7d|ISO>] [--limit <n>] [--json]
bun bin/breaker.mjs show <session-id-or-substring> [--json]
bun bin/breaker.mjs doctor [--json]
bun bin/breaker.mjs path
bun bin/breaker.mjs reset <session-id-or-substring>
bun bin/breaker.mjs reset --all
```

`status` 第一行显示当前运行的插件版本，每个会话行末尾的 `v<version>` 是该会话最后一次写入时的版本，便于区分不同版本产生的数据。
更新后如何让已有 agent 会话重新加载 hook 并验证版本，见
[安装、更新与回滚](install.md#更新后已有-agent-会话怎么用上)。

`events` 读取 `events.jsonl`，可按 session 子串、时间范围（相对时间如 `7d`，或 ISO 时间）和最近条数过滤；`show` 把一个会话的状态与对应事件放在一起；`doctor` 检查 CLI/库副本版本、Codex hooks 和过期会话。脚本化场景统一加 `--json`。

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

默认是 `enforce`，但两层都不是第一次越线就硬停：网关侧第 3 次只注入警告、第 5 次才 `409` 一次；Codex 侧第一次低产出压缩只警告并放行，`SessionStart` 或 `UserPromptSubmit` 把收敛指令注入 agent，下一次仍低产出且窗口内至少 3 次自动压缩时才中止。`maxRejects=1` 把实际影响限制在一次。

如果误伤，先切到 `observe` 收集记录。只装网关插件时，Codex 的 `enforce` 没有拦截点，实际效果等同于 `advisory`；装了三条 Codex hook 后才会先警告、再中止一次自动压缩，并在中止后的下一条用户消息里把 checkpoint 要求送进模型。
