# 开发

## 运行测试

```bash
git clone https://github.com/mtul0729/magpie-compaction-breaker.git
cd magpie-compaction-breaker
bun test
```

## 版本 bump 护栏

运行时文件（`package.json`、`.codex-plugin/plugin.json`、`codex-hooks.json`、
`breaker.hooks.mjs`、`breaker.middleware.js`、`lib/`、`bin/`）相对 `origin/main`
（本地没有远端跟踪分支时用 `HEAD~1`）一旦有改动，
`package.json` 和 `.codex-plugin/plugin.json` 的版本必须同时提高；否则 `bun test` 会失败并
列出需要 bump 的文件。

```bash
bun scripts/version-guard.mjs             # 已提交 + 未提交改动
bun scripts/version-guard.mjs --committed # 只检查将要 push 的提交
```

确认这次改动确实不需要 bump 时，可以临时设置 `COMPACTION_BREAKER_SKIP_VERSION_BUMP=1`，
但不要把它当成常规路径。

把检查接到 pre-push。仓库带了 `.githooks/pre-push`，每个 clone 执行一次；
`bun run release:local` 也会在缺少配置时自动设置：

```bash
git config core.hooksPath .githooks
```

## 代码结构

| 路径 | 职责 |
| --- | --- |
| `breaker.hooks.mjs` | magpie 网关 hook：识别压缩请求、计数、写 checkpoint、注入警告 |
| `breaker.middleware.js` | magpie 网关 middleware：对打了标记的压缩请求返回一次 `409` |
| `lib/detect.mjs` | 各 agent 的压缩提示词识别、标题排除、Codex `compaction` 条目指纹 |
| `lib/store.mjs` | 状态、事件日志、checkpoint 模板、会话 key |
| `lib/version.mjs` | 从 `package.json` 读取插件版本，供事件、状态、checkpoint 和 `status` 标注 |
| `lib/codexWarning.mjs` | Codex warning 注入：读取 `precompact:` 状态、选择 warning/blocked 文案、保证只注入一次 |
| `bin/codex-precompact.mjs` | Codex `PreCompact` 的判断逻辑 |
| `bin/codex-sessionstart.mjs` | Codex `SessionStart` 的收敛指令注入 |
| `bin/codex-promptsubmit.mjs` | Codex `UserPromptSubmit` 的兜底注入（压缩被中止后没有 `SessionStart` 时） |
| `bin/*.cmd` | sh / `cmd.exe` 两用的 polyglot 启动器 |
| `bin/breaker.mjs` | CLI 入口：解析命令并分发 |
| `lib/cli/` | CLI 命令实现：`status`、`events`、`show`、`doctor`、`checkpoints`、`reset`；参数解析、时间与输出格式各自独立 |
| `codex-hooks.json` | 导入到 `~/.codex/hooks.json` 的 hook 清单 |
| `package.json` | magpie hook / middleware / options 声明 |
| `test/` | 单元与集成测试 |

## 测试覆盖

测试覆盖：各 agent 的压缩系统提示/用户提示、Codex `compaction_trigger` 与 `compaction` 条目指纹、标题排除、长文本远距离误报、长时间空闲后重新起算、三种模式的状态机、第 3 次警告不拦截、第 5 次才阻断、警告过期后重新警告、marker 注入/剥离、Responses 请求的拒绝、`maxRejects` 后的自动放行；Codex `PreCompact` hook 的手动压缩排除、窗口计数、低产出压缩的两次警告/中止序列、被中止的尝试不作为下一次基线、单次大读取不阻断、压缩释放不足、警告过期、冷却放行、observe 和失败放行；`SessionStart` 的 `source=compact` 注入、只注入一次和非压缩会话不注入；`UserPromptSubmit` 在警告后、压缩被中止后的兜底注入、与 `SessionStart` 去重、observe 和失败放行；事件、状态和 checkpoint 的插件版本标注；`status`/`events`/`show`/`doctor` 的 JSON 输出、过滤、会话匹配和安装自检。
