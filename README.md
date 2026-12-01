# magpie-compaction-breaker

在 magpie 网关上检测“压缩抖动”（compaction thrashing）：同一个会话在没有足够新进展的情况下反复压缩上下文。默认先警告、再兜底阻断：第 3 次快速压缩只写 warning checkpoint 并注入收敛提示，第 5 次才拒绝**一次**压缩请求，把控制权交回给你。装了 Codex `PreCompact` hook 后，Codex 的自动压缩也走同一套两阶段策略；也可以切到只观察。

它不计算 token，也不改写对话内容。它识别 agent 发出的压缩专用提示词（Claude Code、Codex、OpenCode、Pi、Gemini CLI、Qwen Code、Minis、Kimi Code、Alma、DeepSeek Harness），以及 Codex 的 `compaction_trigger`。

人：往下看「给人类：在 magpie 界面里点」。agent：直接跳到「给 agent：命令行安装」。

## 两层拦截

这个仓库有两层，分开安装、分开生效：

| 层 | 管什么 | 什么时候生效 |
| --- | --- | --- |
| magpie 网关插件 | 识别各 agent 的压缩提示词，计数、写 checkpoint；第 3 次警告并放行，第 5 次对压缩请求返回一次 409 | 压缩请求经过 magpie 的 hook/middleware 时 |
| Codex `PreCompact` hook | 在 Codex 真正压缩前拿到 `trigger`，可以先警告，必要时中止这次压缩 | Codex 本地或远程压缩开始前 |

Codex 的 `compaction_trigger` 在 magpie 内部就被接管了（`codexCompact`），不会经过网关 hook 或 middleware。所以只装网关插件时：

- 插件看不到 Codex 发出压缩请求的那一刻；
- `enforce` 无法拒绝 Codex 的压缩；
- 插件只能在**下一次普通请求**里，通过对话历史中新出现的 `{"type":"compaction"}` 条目判断“刚刚压缩过”，退化为 `advisory`。

Codex 自己提供了更早的拦截点：`PreCompact`。本仓库带一个 Codex 插件清单（`.codex-plugin/plugin.json`）和 `codex-hooks.json`，由 magpie 导入后写进 `~/.codex/hooks.json`：

```json
{
  "hooks": {
    "PreCompact": [
      {
        "matcher": "auto",
        "hooks": [
          {
            "type": "command",
            "command": "\"${CLAUDE_PLUGIN_ROOT}/bin/codex-precompact.cmd\"",
            "timeout": 10
          }
        ]
      }
    ],
    "SessionStart": [
      {
        "matcher": "compact",
        "hooks": [
          {
            "type": "command",
            "command": "\"${CLAUDE_PLUGIN_ROOT}/bin/codex-sessionstart.cmd\"",
            "timeout": 10
          }
        ]
      }
    ]
  }
}
```

这两个 hook 配合，先警告、再兜底阻断：

- 只看 `trigger === "auto"`；手动 `/compact` 永远不计数、不拦截；
- 同一 `session_id` 在 10 分钟内第 3 次自动压缩时，只写 warning checkpoint，输出 `{"continue":true,"systemMessage":"…"}`，这次压缩照常放行；
- 压缩完成后，Codex 触发 `SessionStart`（`source=compact`）；`bin/codex-sessionstart.cmd` 把一段收敛指令注入模型上下文：不要整文件重读、先填 checkpoint、减少大段输出、遇到决策点停下来问人；
- 如果警告后没有恢复，同一窗口内第 5 次自动压缩才输出 `{"continue":false,"stopReason":"…"}`，真正中止；
- 同一触发窗口只拦一次（`maxRejects=1`），之后 30 分钟冷却期内自动压缩放行，避免把会话永久卡死；
- 任何输入或状态异常都输出 `{"continue":true}`，失败时放行；
- 状态写进与网关插件相同的目录，key 带 `precompact:` 前缀，`bun bin/breaker.mjs status` 和 `reset` 都能看到。

命令入口是 `bin/codex-precompact.cmd`，一个同时能被 sh 和 `cmd.exe` 执行的 polyglot 启动器（扩展名是 `.cmd`，但第一行是 `#!/bin/sh`，macOS/Linux 照常按脚本跑）。它不要求机器上预装 bun 或 node，按顺序找运行时：

1. `COMPACTION_BREAKER_BUN` 指向的 bun（显式覆盖）；
2. **magpie 自己为插件下载的 Bun**：`$XDG_CACHE_HOME/magpie/bun/<version>/magpie-bun`（musl Linux 在 `bun/musl/` 下；Windows 是 `%XDG_CACHE_HOME%` 或 `%USERPROFILE%\.cache\magpie`，可执行文件叫 `magpie-bun.exe`）。版本优先取 `state.json` 里的 `current`，没有时取该目录下最新的一个。magpie 能跑插件就一定有它，所以正常安装不需要机器上另外有 bun；
3. PATH 上的 `bun`（Windows 上 `bun.exe`）；
4. PATH 上的 `node`（Windows 上 `node.exe`）；
5. 都没有：输出 `{"continue":true}` 放行。

第 5 步意味着没装任何 JS 运行时的机器不会因为 hook 报错弄坏会话，代价是这一层拦截静默失效，只剩 magpie 网关那层的观测。便携版 magpie（数据目录在可执行文件旁边）或自定义缓存目录不在上面的位置时，用 `COMPACTION_BREAKER_BUN` 指到实际的 bun 二进制即可。

覆盖的平台就是 magpie 支持的平台：macOS、Windows、Linux（含 musl/Alpine）、Docker 和 Termux。Codex 在 Windows 上用 `cmd.exe /C` 跑 hook，在其它系统上用 `$SHELL -lc`，同一个文件两半各管一边，不需要你改命令。

`SessionStart` 的 `codex-sessionstart.cmd` 是一个薄包装：设置 `COMPACTION_BREAKER_EVENT=sessionstart` 后复用同一个启动器，运行时查找逻辑只维护一份。

## 为什么需要

压缩本身不是问题，连续压缩才是。典型失控长这样：

1. agent 读了太多大文件，上下文被填满；
2. 压缩后只做了两步，又满了；
3. 再压缩，再读同样的文件，再满；
4. 每轮真正推进的工作接近于零，token 和时间都花在摘要与重读上。

这时继续让它“再试一次”通常只会重复第 3 步。更有用的动作是停下来，把目标、已验证内容、排除项、下一步和“不要再整读哪些文件”写成 checkpoint，由人决定是否继续。

## 安装

两条路线装的是同两样东西，任选其一。网关插件和 Codex hook 是分开的两层，只装网关插件时，Codex 的 `enforce` 没有拦截点（原因见上一节）。

### 给人类：在 magpie 界面里点

1. 打开 magpie 窗口的 **插件** 页，滚到底部 **已有想装的？**，填入
   `github:mtul0729/magpie-compaction-breaker`（本地目录或 git 地址也行），按 **安装**。
   装好后确认这一行是开着的。这是网关插件。
2. 切到 **资源库 → Claude 插件**，在 **查找插件** 的输入框里填 `mtul0729/magpie-compaction-breaker`
   （这个框认 `owner/repo` 或 git 地址，不认 `github:` 前缀），点 **查找插件**；
   勾选找到的 `magpie-compaction-breaker`，在下面 `for` 的 agent 里勾上 Codex，点 **安装**。
   这一步把 `PreCompact` 和 `SessionStart` 条目写进 `~/.codex/hooks.json`。
3. 下次启动 Codex 时，hooks 审查里会多出 `PreCompact`（matcher 为 `auto`）和
   `SessionStart`（matcher 为 `compact`）两条。信任它们才会执行；
   命令不变时，信任一直有效。这一步只能由人做，agent 替不了。

想先只观察，不想被拦：装完后在 **插件 → 已安装 → 选项** 里把 `mode` 改成 `observe`，
看 `breaker status` 的记录符合预期，再改回 `enforce`。

### 给 agent：命令行安装

如果你是被派来安装的 agent：下面就是完整安装，不需要人等界面。

```bash
git clone https://github.com/mtul0729/magpie-compaction-breaker.git
cd magpie-compaction-breaker
magpie plugin add "$PWD" && magpie plugin on magpie-compaction-breaker
magpie library plugin import "$PWD" agents=codex
```

不 clone 也可以直接指向仓库：

```bash
magpie plugin add github:mtul0729/magpie-compaction-breaker
magpie library plugin import mtul0729/magpie-compaction-breaker agents=codex
```

装完自检，两条都应命中：

```bash
magpie plugin list | grep compaction-breaker
magpie library plugin list
```

第二条应显示 `magpie-compaction-breaker 2 hooks → codex`。然后把「下次启动 Codex 时信任 hooks 审查里的 `PreCompact` 和 `SessionStart`」转告用户——这一步 agent 做不了。

### 安装细节

`magpie plugin add` 记录的是安装时的路径，移动目录后要重新 add。`library plugin import` 会把文件复制进 magpie 的 library，更新用：

```bash
magpie library plugin update magpie-compaction-breaker
```

导入会保留 `~/.codex/hooks.json` 里用户已有的条目；`magpie library plugin rm magpie-compaction-breaker` 只移除 magpie 写进去的 `PreCompact` 条目。

注意：`library plugin import` 直接改真实的 `~/.codex/hooks.json`，即使把 `XDG_CONFIG_HOME` 指到别处也一样。想隔离试装，事后要检查这个文件有没有多出来的条目。

不写 options 时以 `enforce` 运行：第 3 次快速压缩只警告，第 5 次才拒绝，且每个触发窗口最多只拒绝一次（`maxRejects=1`）。如果你想先确认不会误伤，可以显式设为 `observe` 跑一段时间，看 `breaker status` 里的记录符合预期后再恢复默认。

## 三种模式

| 模式 | 行为 | 风险 |
| --- | --- | --- |
| `enforce`（默认） | 网关侧第 3 次快速压缩写 warning checkpoint 并注入警告、不拦截；第 5 次才给该次压缩请求打标记，middleware 返回一次 `409`。Codex 侧第 3 次只警告并注入收敛指令，第 5 次才返回一次 `continue:false` | 中；agent 会看到一次错误，需要人恢复或让它带着 checkpoint 重试 |
| `advisory` | 第 3 次起在本会话请求的系统提示前注入警告和收敛提示，第 5 次改注入阻断提示，但从不拒绝请求 | 低；会改系统提示，可能影响 prompt cache 并增加少量 token |
| `observe` | 只记录状态；达到警告/阻断阈值时写对应 checkpoint 和事件日志，不改请求 | 接近零；只多一次本地读写 |

默认就是 `enforce`。网关插件和 Codex hook 各自读取自己的模式：网关用 `magpie plugin options`，Codex hook 用 `COMPACTION_BREAKER_CODEX_MODE`。如果你还不确定阈值是否合适，可以先把两边都切到 `observe` 验证一段时间，再回到 `advisory` 或 `enforce`。

## 参数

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

“快速压缩”的判定是：距上次压缩不足 `minSecondsBetween`，**或**距上次压缩不足 `fastWindowMinutes` 且期间不同的普通请求数少于 `minNormalTurns`。两者满足其一即计数；会话里的第一次压缩只算作连续计数的起点，不会单独触发。连续计数达到 `warnThreshold` 先警告；警告未过期且继续达到 `blockThreshold` 才阻断一次。

Codex `PreCompact` hook 不经过 magpie，读不到上面的 `magpie plugin options`，用自己的环境变量：

| 变量 | 默认 | 含义 |
| --- | --- | --- |
| `COMPACTION_BREAKER_CODEX_MODE` | `enforce` | `enforce` / `observe` / `off`；`observe` 只写 checkpoint，不中止也不注入 |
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

## 会话如何归并

优先用 magpie 的 `ctx.session`；没有时退化为 `agent:cwd`。后者会把同一 agent 在同一目录下的不同会话合并计数。如果你的客户端不提供 session id，请把阈值调保守一些，或只使用 `observe`/`advisory`。

Codex `PreCompact` hook 直接用输入里的 `session_id`，不经过 magpie，也不会退回 `agent:cwd`。

## 检测范围与限制

- 压缩通过提示词识别，而不是协议字段：agent 改文案后可能漏检。可用 `patterns` 补充。
- 通用 Responses 客户端的 `input` 中出现 `{"type":"compaction_trigger"}` 时直接判定为压缩；Codex 自己的请求走 magpie 内部压缩，见上文。
- Codex 压缩后，后续请求历史里会带 `{"type":"compaction",...}`。插件用它的 `id`/`encrypted_content` 指纹判断是否出现了新的压缩，第一次见到只记录不计数。
- 装了 Codex `PreCompact` hook 后，Codex 的自动压缩在发生前就会被计数；手动 `/compact` 由 matcher 和脚本双重排除。
- 标题生成请求会被排除，避免把“起标题”当成压缩。
- 只检查系统提示和最后一条用户消息，且通用正则只匹配开头 2000 字符，降低普通对话提到“总结”时的误报。
- 子 agent 请求也会被计数。如果某个 agent 大量派生 subagent，建议用 `ignoreAgents` 排除，或只用 `observe`。
- 所有失败都是 fail-open：hook 异常、状态文件损坏、middleware 异常都会放行请求。宁可漏拦，不阻断正常流量。

## 回滚

```bash
magpie plugin off magpie-compaction-breaker
magpie plugin rm magpie-compaction-breaker
magpie library plugin rm magpie-compaction-breaker
```

前两条移除网关插件；第三条移除 Codex hook 和 library 里的副本。`magpie library plugin rm` 只删除 magpie 写入的条目，用户自己的 hook 保留。

状态目录不会自动删除：

```bash
rm -rf "${XDG_CONFIG_HOME:-$HOME/.config}/magpie/compaction-breaker"
```

## 风险判断

“写个插件做熔断，风险很低”只对 `observe` 成立。`advisory` 的风险主要是 prompt cache 失效和额外 token；`enforce` 会真实地拒绝一次压缩请求，agent 可能把它显示成错误，直到你恢复或 `maxRejects` 放行。默认是 `enforce`，但两层都不是第一次越线就硬停：网关侧第 3 次只注入警告、第 5 次才 409 一次；Codex 侧第 3 次只警告并放行，`SessionStart` 把收敛指令注入 agent，同一窗口到第 5 次才中止。`maxRejects=1` 把实际影响限制在一次。如果误伤，先切到 `observe` 收集记录。只装网关插件时，Codex 的 `enforce` 没有拦截点，实际效果等同于 `advisory`；装了 `PreCompact` + `SessionStart` hook 后才会先警告、再中止一次自动压缩。

## 开发

```bash
git clone https://github.com/mtul0729/magpie-compaction-breaker.git
cd magpie-compaction-breaker
bun test
```

测试覆盖：各 agent 的压缩系统提示/用户提示、Codex `compaction_trigger` 与 `compaction` 条目指纹、标题排除、长文本远距离误报、长时间空闲后重新起算、三种模式的状态机、第 3 次警告不拦截、第 5 次才阻断、警告过期后重新警告、marker 注入/剥离、Responses 请求的拒绝、`maxRejects` 后的自动放行，以及 Codex `PreCompact` hook 的手动压缩排除、窗口计数、第 3 次警告、第 5 次中止、警告过期、冷却放行、observe 和失败放行；`SessionStart` 的 `source=compact` 注入、只注入一次和非压缩会话不注入。

## 许可证

[MIT](LICENSE)
