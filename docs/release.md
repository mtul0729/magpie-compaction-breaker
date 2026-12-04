# 发布与本地更新

这个仓库有三层，`git push` 只完成第一层。只推送而不更新本机，会出现“仓库已经是新版本，Codex hook 还在跑旧版本”的情况。

| 层 | 来源 | 更新方式 |
| --- | --- | --- |
| Git 仓库 | `origin/main` | `git push` |
| magpie 网关插件 | 本仓库路径安装，直接读源码 | `magpie plugin update` 重载插件宿主 |
| Codex hook | `~/.config/magpie/library/plugins/` 下的复制件 | `magpie library plugin update magpie-compaction-breaker` |

## 标准发布流程

每次修改 `bin/`、`lib/`、hook 或 middleware 后，按顺序执行：

0. 每个 clone 只做一次：`git config core.hooksPath .githooks`。没有这一步，
   `pre-push` 护栏不会运行；`release:local` 会自动补上。
1. 补测试并运行 `bun test`。
2. 同时提升 `package.json` 和 `.codex-plugin/plugin.json` 的版本号，两个文件必须一致。
3. 运行 `bun run check:version`，确认版本护栏通过。
4. 提交改动，提交信息遵循 Conventional Commits，例如 `fix(codex): correct cooldown wording`。
5. 运行 `bun run release:local`。它会：
   - 执行 `magpie plugin update`，重载网关插件宿主；
   - 执行 `magpie library plugin update magpie-compaction-breaker`，刷新 Codex hook 副本；
   - 执行 `bun bin/breaker.mjs doctor`，要求 0 error。
6. 确认 `doctor` 通过后再 `git push`。`pre-push` 会先跑版本护栏，再跑 `doctor`；本机 hook 副本没跟上时，推送会被拒绝。
7. 发布后在其它机器上拉取更新，并重复第 5 步。

如果只想跳过其中一层，可以显式运行：

```bash
bun run release:local --skip-gateway
bun run release:local --skip-hooks
```

## 验证

```bash
bun bin/breaker.mjs doctor
bun bin/breaker.mjs status
```

`doctor` 必须显示 `library copy <version> matches`。`status` 的新记录会在下一次状态写入时带上新版本号；旧记录保留当时运行的版本，出现 `v0.6.1` 不代表安装失败。

查看某个会话时，`show <session-id>` 会优先显示正在警告或阻断的 hook 状态，并在 `related:` 一行列出另一个 key。需要精确查看时也可以直接用 `show precompact:<session-id>`。

## 已有会话

- 只改脚本、hook 条目和命令不变：下一次 hook 事件通常就会读到新副本；要确定无误，退出 Codex 后执行 `codex resume <session-id>`。
- 新增或修改了 hook 条目：必须退出并重新启动 Codex，并在 hooks 审查里信任新条目。
- 网关插件：`magpie plugin update` 重载宿主后，下一次请求即使用新代码，不必重启 Codex。

## 回滚

1. 在仓库里检出上一个已知良好的提交。
2. 提升一个补丁版本号并提交，避免版本号回退造成缓存歧义。
3. 重新执行 `bun run release:local`。
4. 用 `bun bin/breaker.mjs doctor` 确认副本与仓库一致。
