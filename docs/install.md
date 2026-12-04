# 安装、更新与回滚

这个仓库有两层，分开安装、分开生效。本文只讲安装生命周期；为什么需要两层见 [工作原理](how-it-works.md)，参数和模式见 [配置](configuration.md)。

| 层 | 安装 | 更新 |
| --- | --- | --- |
| magpie 网关插件 | `magpie plugin add "$PWD"` | 路径安装：源码目录就是运行目录，`magpie plugin update` 会重启插件宿主（路径插件本身被跳过），或重新 `magpie plugin add "$PWD"`。移动目录后必须重新 add |
| Codex hooks | `magpie library plugin import "$PWD" agents=codex` | `magpie library plugin update magpie-compaction-breaker`，或界面：资源库 → Claude 插件 → 点插件行 → `Update` |

## 给人：在 magpie 界面里点

1. 打开 magpie 窗口的 **插件** 页，滚到底部 **已有想装的？**，填入
   `github:mtul0729/magpie-compaction-breaker`（本地目录或 git 地址也行），按 **安装**。
   装好后确认这一行是开着的。这是网关插件。
2. 切到 **资源库 → Claude 插件**，在 **查找插件** 的输入框里填
   `mtul0729/magpie-compaction-breaker`（这个框认 `owner/repo` 或 git 地址，不认 `github:` 前缀），
   点 **查找插件**；勾选找到的 `magpie-compaction-breaker`，在下面 `for` 的 agent 里勾上 Codex，点 **安装**。
   这一步把 `PreCompact`、`SessionStart` 和 `UserPromptSubmit` 条目写进 `~/.codex/hooks.json`。
3. 下次启动 Codex 时，hooks 审查里会多出 `PreCompact`（matcher 为 `auto`）、
   `SessionStart`（matcher 为 `compact`）和 `UserPromptSubmit`（无 matcher）三条。
   信任它们才会执行；命令不变时，信任一直有效。
   这一步只能由人做，agent 替不了。已经运行的 Codex 不会热加载新增 hook；必须退出并
   重新启动一次，`UserPromptSubmit` 才会被加载。

想先只观察，不想被拦：装完后在 **插件 → 已安装 → 选项** 里把网关侧的 `mode` 改成 `observe`，
看 `breaker status` 的记录符合预期，再改回 `enforce`。Codex hook 侧另有
`COMPACTION_BREAKER_CODEX_MODE=observe`，见 [配置](configuration.md#codex-hook-环境变量)。

## 给 agent：命令行安装

如果你是被派来安装的 agent：下面是完整安装，不需要人等界面。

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

第二条应显示 `magpie-compaction-breaker 3 hooks → codex`。然后把“下次启动 Codex 时信任
hooks 审查里的 `PreCompact`、`SessionStart` 和 `UserPromptSubmit`”转告用户——这一步 agent 做不了。

## 更新

两层是两个独立产物。改了哪一层，就更新哪一层；两层都改，就两个都做。
维护者发版时的完整顺序见 [发布与本地更新](release.md)。

### 网关插件

路径安装时，`magpie plugin add` 记录的是安装时的路径，插件直接从该目录加载，没有复制件。
源码改动已经生效，只差插件宿主重新加载：

```bash
magpie plugin update
```

`magpie plugin update` 会拉取 npm 和 git 插件的新版本；路径插件会被跳过，但命令最后仍会重启插件宿主，所以路径插件的新代码也会被重新加载。也可以重新执行 `magpie plugin add "$PWD"`。

如果用 `github:...` 或 git 地址安装，`magpie plugin update` 会重新拉取该地址并重启宿主。

移动目录后必须重新 `magpie plugin add`。

### Codex hook 的 library 副本

资源库保存的是插件目录的一份复制件，源码改动不会自动进入 Codex hook。更新命令：

```bash
magpie library plugin update magpie-compaction-breaker
```

界面里也有同一个操作：**资源库 → Claude 插件 → 点插件那一行**打开详情，底部按钮是
`Update`（中文界面里这条目前仍显示英文）。它不在列表行上，也不在 **插件** 页。

更新会重新读取 source，保留已勾选的 agents 和开关状态。

## 更新后，已有 agent 会话怎么用上

更新完成不等于正在运行的 Codex 会自动换掉已加载的 hook。按变更层判断：

| 变更 | 新会话 | 正在运行的会话 | 要做什么 |
| --- | --- | --- | --- |
| magpie 网关插件 | 使用新代码 | 下一次请求由重载后的插件宿主处理 | 执行 `magpie plugin update`；不必重启 Codex |
| Codex hook 脚本，hook 条目不变 | 使用新脚本 | 下一次 hook 事件会执行 library 副本里的新脚本 | 可以继续用；要确定无误，退出后执行 `codex resume <session-id>` |
| 新增或修改 hook 条目/命令 | 启动时加载 | 旧进程不会加载新条目 | 退出 Codex，重新启动或 `codex resume <session-id>`，并在 hooks 审查里信任新条目 |

最稳妥的一次完整更新：

```bash
bun run release:local
```

这个命令会重载网关插件、刷新 Codex hook 副本，并运行 `doctor`。

然后：

1. 退出旧的 Codex 进程。
2. 用 `codex resume <session-id>` 恢复原会话；不知道 ID 就运行 `codex resume` 选择。恢复保留历史，但会启动新进程并重新加载 hook 声明。
3. 如果 hooks 审查提示新条目，选择信任。
4. 发一条消息或触发一次压缩。
5. 验证版本：`bun bin/breaker.mjs show <session-id>` 应显示与 `package.json` 一致的版本号；`status` 对应行末尾也应出现该版本。版本只在产生下一次状态写入时记录，旧行显示旧版本或 `v-` 不代表安装失败。

只改脚本、hook 条目和命令不变时，运行中的进程可能在下一次事件直接读到新脚本；但不要把这一实现细节当成保证，`codex resume` 才是确定性的做法。

Codex 0.172.0 的行为依据：`openai/codex@3d86e43b075adeba2193ec5c22ac92f55afd82e6:codex-rs/core/src/session/session.rs:1705` 在创建会话时构建 hooks，`codex-rs/hooks/src/engine/mod.rs:314` 发现 hook 声明，`codex-rs/hooks/src/engine/command_runner.rs:283` 在事件发生时启动命令；`codex-rs/cli/src/main.rs:212` 定义了恢复已有会话的命令。

## 写入了什么

资源库安装会写入 `~/.codex/hooks.json`：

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
    ],
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "\"${CLAUDE_PLUGIN_ROOT}/bin/codex-promptsubmit.cmd\"",
            "timeout": 10
          }
        ]
      }
    ]
  }
}
```

`PreCompact` 只在 `trigger === "auto"` 时计数；手动 `/compact` 永远不计数、不拦截。
`SessionStart` 只在 `source === "compact"` 时注入收敛指令。`UserPromptSubmit` 没有 matcher，
每次用户消息都会执行；它只在 warning 或 block 尚未注入、且仍在有效窗口内时才输出内容，
所以不会重复打扰。压缩被中止时不会产生 `SessionStart(compact)`，这条 hook 是模型仍能看到
拦截原因和 checkpoint 路径的兜底；它和 warning 注入使用独立标记，不会被早先的 warning 挡住。
前提是 Codex 已在安装或更新后重启一次，并在 hooks 审查里信任了这条新条目；运行中的旧进程
不会自动加载它。

导入会保留 `~/.codex/hooks.json` 里用户已有的条目；`magpie library plugin rm magpie-compaction-breaker` 只移除 magpie 写进去的条目。

## 隔离试装

`library plugin import` 直接改真实的 `~/.codex/hooks.json`，即使把 `XDG_CONFIG_HOME` 指到别处也一样。
想隔离试装，事后要检查这个文件有没有多出来的条目。

## 运行环境

命令入口是 `bin/codex-precompact.cmd`，一个同时能被 sh 和 `cmd.exe` 执行的 polyglot 启动器
（扩展名是 `.cmd`，但第一行是 `#!/bin/sh`，macOS/Linux 照常按脚本跑）。它不要求机器上预装 bun 或 node，
按顺序找运行时：

1. `COMPACTION_BREAKER_BUN` 指向的 bun（显式覆盖）；
2. **magpie 自己为插件下载的 Bun**：`$XDG_CACHE_HOME/magpie/bun/<version>/magpie-bun`
   （musl Linux 在 `bun/musl/` 下；Windows 是 `%XDG_CACHE_HOME%` 或 `%USERPROFILE%\.cache\magpie`，
   可执行文件叫 `magpie-bun.exe`）。版本优先取 `state.json` 里的 `current`，没有时取该目录下最新的一个。
   magpie 能跑插件就一定有它，所以正常安装不需要机器上另外有 bun；
3. PATH 上的 `bun`（Windows 上 `bun.exe`）；
4. PATH 上的 `node`（Windows 上 `node.exe`）；
5. 都没有：输出 `{"continue":true}` 放行。

第 5 步意味着没装任何 JS 运行时的机器不会因为 hook 报错弄坏会话，代价是这一层拦截静默失效，
只剩 magpie 网关那层的观测。便携版 magpie（数据目录在可执行文件旁边）或自定义缓存目录不在上面的位置时，
用 `COMPACTION_BREAKER_BUN` 指到实际的 bun 二进制即可。

覆盖的平台就是 magpie 支持的平台：macOS、Windows、Linux（含 musl/Alpine）、Docker 和 Termux。
Codex 在 Windows 上用 `cmd.exe /C` 跑 hook，在其它系统上用 `$SHELL -lc`，同一个文件两半各管一边，
不需要改命令。

`codex-sessionstart.cmd` 和 `codex-promptsubmit.cmd` 都是薄包装：分别设置
`COMPACTION_BREAKER_EVENT=sessionstart` / `promptsubmit` 后复用同一个启动器，
运行时查找逻辑只维护一份。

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
