# magpie-compaction-breaker

在 magpie 网关上检测 **压缩抖动**（compaction thrashing）：同一个会话在没有足够新进展的情况下反复压缩上下文。

默认分两阶段处理：

- 第 3 次快速压缩：写 warning checkpoint、注入收敛提示，这次压缩放行；
- 第 5 次：拒绝一次压缩请求，把控制权交回用户；
- 同一触发窗口最多拒绝一次，之后进入冷却；
- 任何异常都放行，不阻断正常会话。

它不计算 token，也不改写对话内容。它识别各 agent 发出的压缩专用提示词和 Codex 的 `compaction_trigger`；可选安装 Codex `PreCompact` hook，在压缩真正开始前介入。

## 两层拦截

| 层 | 作用 | 生效点 |
| --- | --- | --- |
| magpie 网关插件 | 识别压缩提示词，计数，写 checkpoint；第 3 次警告，第 5 次返回一次 `409` | 压缩请求经过 magpie 时 |
| Codex `PreCompact` hook | 在 Codex 压缩前拿到 `trigger`，第 3 次警告，第 5 次中止一次 | Codex 本地或远程压缩开始前 |

两层分开安装、分开生效。只装网关插件时，Codex 的 `enforce` 没有拦截点，会退化为事后观测；两层都装才会在 Codex 压缩前警告并中止。原因见 [工作原理](docs/how-it-works.md)。

## 快速开始

### 人：在 magpie 界面里点

1. 打开 magpie 的 **插件** 页，滚到底部 **已有想装的？**，填入
   `github:mtul0729/magpie-compaction-breaker`（本地目录或 git 地址也行），按 **安装**。
   装好后确认这一行是开着的。这是网关插件。
2. 切到 **资源库 → Claude 插件**，在 **查找插件** 里填
   `mtul0729/magpie-compaction-breaker`（这个框认 `owner/repo` 或 git 地址，不认 `github:` 前缀），
   勾选找到的插件，在 `for` 里勾上 Codex，点 **安装**。
3. 下次启动 Codex 时，在 hooks 审查里信任新增的 `PreCompact` 和 `SessionStart` 两条。
   这一步只能由人完成。

想先只观察，不想被拦：在 **插件 → 已安装 → 选项** 里把网关侧的 `mode` 改成 `observe`；
Codex hook 侧用 `COMPACTION_BREAKER_CODEX_MODE=observe`。确认记录符合预期后再收紧。

完整的界面步骤、更新方式和回滚见 [安装、更新与回滚](docs/install.md)。

### agent：命令行安装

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

装完自检：

```bash
magpie plugin list | grep compaction-breaker
magpie library plugin list
```

第二条应显示 `magpie-compaction-breaker 2 hooks → codex`。最后把“下次启动 Codex 时信任 hooks 审查里的 `PreCompact` 和 `SessionStart`”转告用户。

## 文档

| 文档 | 内容 |
| --- | --- |
| [安装、更新与回滚](docs/install.md) | 界面与 CLI 安装、两层分别怎么更新、试装隔离、运行环境、回滚 |
| [工作原理](docs/how-it-works.md) | 为什么需要、两层拦截、Codex 压缩路径、状态机、检测范围、会话归并 |
| [配置](docs/configuration.md) | 模式、网关参数、Codex 环境变量、状态与 checkpoint、风险判断 |
| [开发](docs/development.md) | 测试命令、覆盖范围、代码结构 |

## 风险

默认是 `enforce`。它不是第一次越线就硬停：网关侧第 3 次只警告、第 5 次才 `409` 一次；Codex 侧第 3 次警告并注入收敛指令，同一窗口到第 5 次才中止。`maxRejects=1` 把实际影响限制在一次。

第一次使用建议先切到 `observe`，看 `breaker status` 的记录符合预期后再收紧。误伤时先回 `observe` 收集记录。完整说明见 [配置](docs/configuration.md#风险判断)。

## 许可证

[MIT](LICENSE)
