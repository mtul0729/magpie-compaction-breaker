# Phase 1 Review 接口实施计划

> **供 agentic worker 使用：** 必需子技能：使用 `superpowers:subagent-driven-development`（推荐）或 `superpowers:executing-plans` 按任务逐项执行本计划。使用复选框（`- [ ]`）跟踪进度。

**目标：** 构建持久化的按月 history ledger，以及可由外部 agent 驱动的确定性本地 `breaker review status/export/summary/submit` 回环；不改变压缩决策，也不新增 LLM/网络依赖。

**架构：** `lib/history.mjs` 负责按月只追加 JSONL、持久序列计数器、保留期和脱敏。`lib/review.mjs` 负责 review 状态、due 计算、bundle 构建/hash、确定性 summary，以及 review 校验/存储。Hook 只在既有决策完成后追加 history；所有 history 异常都被吞掉。

**技术栈：** Bun 1.4.4、ESM JavaScript、Node 内置模块（`node:fs`、`node:path`、`node:crypto`）、`bun:test`。

**规格：** `docs/rfc/0001-review-and-explain-interface.md`（仅 Phase 1；OQ-1 到 OQ-7 需要 owner 在执行前批准）

状态：草稿
负责人：myul（仓库 owner）
最后验证：7f2f873（2026-12-02，`bun test` → 86 pass / 0 fail）
实施范围：`docs/rfc/0001-review-and-explain-interface.md`（仅 Phase 1）

## 执行契约

```text
执行 docs/plans/0001-review-phase1.md。
本文档拥有终态、五类边界、预授权裁决和停止条件。
按任务顺序推进；每个绿色切片单独提交，并更新偏差台账。
命中停止条件时结束本轮：报告阻塞、选项、成本和需要 owner 决定的一个问题。
不要修改 hook 决策或判据，不要新增依赖，不要越过硬边界。
```

## 全局约束

- 不新增运行时依赖；使用项目已有的 Bun 和 Node 内置模块。
- 不进行 LLM 调用、不读取 provider key、不读取 transcript、不发起外部网络请求。
- 不改变 `continue`、`stopReason`、`systemMessage`、hook 判据或注入文本。
- 保持现有 86 个测试通过；先写测试再实现。
- 不迁移或删除 `events.jsonl`、`state.json`、checkpoint 或现有 schema。
- History 保留 180 天，按月分片；bundle 上限为 2 MiB。
- Review 和 history 存放在本地数据目录，绝不写入 Git。
- 只接受 `schemaVersion: 1`；拒绝未知版本和未知字段。
- 使用两空格缩进、双引号、分号和 ES module。
- 每个绿色任务单独提交，使用 Conventional Commits。

## 计划评审重点

- 并发 hook 写入：两个进程绝不能复用 `seq`，也不能丢失已成功的追加。
- 恶意 review 输入：坏 hash、未知字段、坏证据 ID、坏 confidence、超长 Markdown 和看起来像 shell 的文本必须被拒绝且不执行。
- 空数据和陈旧数据：空 history 不得判定为 due；旧 bundle 不得清除其 `throughSeq` 之后的事件。
- 泄漏：home 路径、用户名、token/cookie 形状的字符串和 checkpoint 文本必须在持久化或导出前脱敏。
- 确定性：相同 bundle 输入必须产生相同 bytes 和 `bundleHash`；超限截断必须稳定且显式。

## 文件结构

| 路径 | 职责 |
| --- | --- |
| `lib/history.mjs` | 按月 JSONL 追加/读取、持久 `seq`、锁、保留期、脱敏 |
| `lib/review.mjs` | Review 状态、due 计算、bundle/hash、summary、校验、submit |
| `bin/breaker.mjs` | 解析 `review status/export/summary/submit` CLI |
| `bin/codex-precompact.mjs` | 写入 Codex allow/warn/block/recovery history |
| `breaker.hooks.mjs` | 写入 gateway warn/trip/recovery history |
| `test/history.test.mjs` | History 单元测试 |
| `test/history-hooks.test.mjs` | Hook 集成与 fail-open 测试 |
| `test/review-status.test.mjs` | Due/status 测试 |
| `test/review-export.test.mjs` | Bundle/hash/截断测试 |
| `test/review-summary.test.mjs` | 七章节 Markdown 测试 |
| `test/review-submit.test.mjs` | 校验/存储/watermark 测试 |
| `test/review-e2e.test.mjs` | CLI export → review → submit → status 回环 |
| `test/history-worker.mjs` | 并发 `seq` 测试的子进程助手 |
| `test/fixtures/` | Golden bundle、summary 和 review fixture |
| `docs/review-schema.md` | 公开的 v1 history、bundle、review、status 契约 |

## Owner 决策

以下决策会阻塞执行。建议答案即计划默认值。

| ID | 待决事项 | 建议答案 | 阻塞任务 |
| --- | --- | --- | --- |
| OQ-1 | 90 天还是 180 天 history 保留期 | 180 天，按月分片 | T-1 |
| OQ-2 | Bundle 采样策略 | 包含全部事件；超过 2 MiB 时保留最新事件并记录截断 | T-4 |
| OQ-3 | Agent 能否直接提交 review？ | 只允许显式 CLI 调用；记录 author；hook 永不提交 | T-6 |
| OQ-4 | `reviews/` 放 Git 还是本地数据？ | 本地数据目录 | T-6 |
| OQ-5 | 旧 schema 兼容策略 | 只接受 v1；拒绝其他版本 | T-4 |
| OQ-6 | “不修改 hook”是否允许加法式 history 写入？ | 允许不改变返回值、判据或输出的加法式观察调用 | T-2 |
| OQ-7 | “恢复信号”是什么？ | Codex：已知非可疑 refill 清除先前 streak；gateway：cooldown 或 warning 过期重置状态；写入带原因的 `recovery` | T-2 |

## 终态

Phase 1 完成时，以下条件全部成立且可复现：

- `bun test` 通过；现有 86 个测试不减少。
- 自动压缩、warning、block 和 recovery 信号写入 `history/YYYY-MM.jsonl`，`seq` 持久且单调。
- `breaker review status [--json]` 确定性返回 `due`、`reasons` 和 pending 计数。
- `breaker review export` 产出稳定排序、可复算的 `bundleHash`、`throughSeq`、已脱敏 checkpoint、无 transcript，并受 2 MiB 上限约束。
- `breaker review summary` 在没有外部 agent 时生成 RFC 的七个章节。
- `breaker review submit` 校验 schema、hash、`throughSeq` 和证据，写入本地 review 文件，并且只按覆盖范围推进 `lastReviewedSeq`。
- 完整的 `status → export → review.json → submit → status` 回环可用。
- 不存在 LLM/provider/key/network 路径，hook 决策保持不变。

## 非目标

- `explain`、`explain set` 或 `COMPACTION_BREAKER_EXPLAIN`；这些属于 Phase 2。
- `policy validate/apply`、自适应阈值或自动策略变更。
- MCP wrapper、magpie UI badge 或 `review-due.json` 主动提醒。
- 存储 transcript、完整 prompt、命令输出、provider key 或 session 原始 ID。
- 修改 `lib/detect.mjs`、`lib/codexWarning.mjs`、`codex-hooks.json` 或 `bin/*.cmd`。
- 回填 history 或迁移现有 events/state/checkpoint。
- 从 hook 自动提交 review。

## 假设与停止条件

| ID | 假设 | 如果为假 |
| --- | --- | --- |
| A-1 | HEAD 是 `7f2f873`；基线为 86 pass / 0 fail。 | 恢复基线，或在 T-1 前停止。 |
| A-2 | History 是加法式遥测；失败绝不影响 hook 结果。 | 如果需要改变决策路径，停止。 |
| A-3 | 采用 RFC 默认值：180 天、2 MiB、稳定排序、脱敏、无 transcript、仅本地 usage API。 | 在受影响任务前停止。 |
| A-4 | 内置模块足以完成锁、哈希、校验和快照。 | 在新增依赖前停止。 |
| A-5 | 现有 state 和 event schema 保持不变。 | 如果需要迁移，停止。 |
| A-6 | Review 是本地数据，不写入 Git。 | OQ-4 批准前阻塞 T-6。 |
| A-7 | “不修改 hook”指不改变决策/输出，而不是零文件编辑。 | 阻塞 T-2；重新设计采集点。 |
| A-8 | Recovery 指现有状态重置，而不是新增检测器。 | 阻塞 T-2；提出更窄的信号。 |

出现以下情况时立即停止：

- 任务开始前 `bun test` 不是 86 pass / 0 fail，除非失败由当前任务造成。
- 下一步需要依赖、外部网络、LLM、provider key 或 transcript。
- 下一步会改变 hook 决策、判据、现有 state 形状或注入输出。
- 下一步需要执行 review 内容或自动提交。
- 当前任务仍有 OQ-2 到 OQ-7 未解决。
- 同一命令以相同错误连续失败三次，且没有新假设。
- 一个任务需要同时查看超过三个模块。
- 某一步需要 push、publish、tag、修改远端或删除数据。

## 边界

### 硬边界

- 不 push、publish、tag、修改远端或删除用户数据。
- 绝不执行 review Markdown、JSON 字段或 checkpoint 中的命令。
- 不存在 LLM/provider/transcript/network 路径。
- 不改变 hook 的 `continue`、`stopReason`、`systemMessage` 或决策判据。
- 不对现有状态做破坏性迁移。

### 契约

- History events、bundle、review、`review-state.json` 和 `review status --json` 是 v1 契约。
- `bundleHash` 覆盖除 `bundleHash` 和 `generatedAt` 之外的全部字段。
- `throughSeq` 是新鲜度 watermark；文件偏移永远不能替代它。
- 未知 schema 版本、未知字段、坏 hash 和缺失证据都要给出具体错误并拒绝。

### 产品

- 保留期、采样、submit 权限和 review 存储位置由 owner 决定。
- Review/explain 永不参与压缩阻断。
- Phase 1 提醒只出现在 CLI/JSON；不注入模型上下文。

### 证据

- 每个任务先有失败测试，再有通过测试。
- Bundle 和 summary 的 golden fixture 必须字节稳定。
- 每次提交前运行 `bun test`；任务级命令必须能在当前环境运行。

### 范围

- 允许修改：`lib/history.mjs`、`lib/review.mjs`、`bin/breaker.mjs`、`bin/codex-precompact.mjs`、`breaker.hooks.mjs`、`test/*.mjs`、`test/helpers.mjs`、`test/fixtures/`、`README.md`、`docs/review-schema.md`。
- `lib/store.mjs` 只允许用于不改变行为的共享路径/读取助手。
- 禁止：依赖、`.codex-plugin/`、`codex-hooks.json`、`bin/*.cmd`、RFC 正文。
- 扩大文件集合前必须停止并询问。

## 预授权裁决

| ID | 情况 | 类别 | 规则 |
| --- | --- | --- | --- |
| P-1 | RFC 未固定内部 history/review 文件名 | 契约 | 自动：选择清晰命名并写入文档，不增加外部字段 |
| P-2 | 测试需要临时 XDG、假时间或 fixture | 证据 | 自动：扩展 `test/helpers.mjs`，不改变生产行为 |
| P-3 | 切片内的文档措辞、链接、示例 | 范围 | 自动：在该切片内修正 |
| P-4 | Fixture 缺少 RFC 字段 | 证据 | 自动：补 fixture；不改变生产 schema |
| P-5 | 未知字段或 schema 版本 | 契约 | 自动：拒绝并测试具体错误 |
| P-6 | 新增运行时依赖 | 契约 | 硬停止 |
| P-7 | 改变 hook 决策/判据/输出 | 产品 | 硬停止 |
| P-8 | 需要 transcript、prompt、命令输出或 key | 产品 | 硬停止 |
| P-9 | 需要 push/publish/tag/remote | 硬边界 | 硬停止 |
| P-10 | Bundle 超过 2 MiB 且 OQ-2 未批准 | 契约 | 默认停止 |
| P-11 | 改变现有 `state.json` 或 event schema | 契约 | 硬停止 |
| P-12 | 当前任务依赖未解决的 OQ | 产品 | 硬停止 |
| P-13 | 修改 Windows `.cmd` 启动器 | 范围 | 默认停止 |
| P-14 | Checkpoint 脱敏类别不清楚 | 契约 | 默认停止 |

## 汇报格式

```text
状态：<branch> at <commit>；<已通过的部分>
证据：<运行的命令与结果>
台账：<新增条目和 ID>
下一步：<task id 及原因>
阻塞：<判定条件、带成本的选项、一个决策问题>
```

## 任务

### 任务 1（T-1）：持久化按月 history ledger

**文件：**
- 新建：`lib/history.mjs`
- 新建：`test/history-worker.mjs`
- 测试：`test/history.test.mjs`

**接口：**
- 消费：绝对数据目录；不导入 hook。
- 产出：
  - `historyPath(dir, at = Date.now()) -> string`
  - `appendHistory(dir, input, { now = Date.now(), maxBytes = 8 * 1024 * 1024 } = {}) -> { ok: true, seq, path } | { ok: false, error }`
  - `readHistory(dir, { since, until } = {}) -> HistoryEvent[]`
  - `redactHistoryText(value) -> string`
  - `HistoryEvent`: `{ seq, at, event, agent, model, sessionHash, repoHash, cause, policyVersion: 1, metrics, decision }`

- [ ] **步骤 1：编写会失败的测试**

```js
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendHistory, historyPath, readHistory } from "../lib/history.mjs";

const T0 = Date.parse("2026-12-02T10:00:00.000Z");
const input = (overrides = {}) => ({
  event: "codex-precompact-warn",
  agent: "codex",
  session: "session-1",
  cwd: "/tmp/project",
  cause: "context-churn",
  decision: "warn",
  metrics: { refillRatio: 6, refillTokens: 100000 },
  ...overrides
});

test("writes one monthly file and increments durable seq", () => {
  const dir = mkdtempSync(join(tmpdir(), "history-"));
  expect(appendHistory(dir, input(), { now: T0 })).toMatchObject({ ok: true, seq: 1 });
  expect(appendHistory(dir, input(), { now: T0 + 1 })).toMatchObject({ ok: true, seq: 2 });
  expect(historyPath(dir, T0)).toBe(join(dir, "history", "2026-12.jsonl"));
  expect(readHistory(dir).map((event) => event.seq)).toEqual([1, 2]);
});

test("two writers keep seq unique and continuous", async () => {
  const dir = mkdtempSync(join(tmpdir(), "history-"));
  const worker = new URL("./history-worker.mjs", import.meta.url).pathname;
  const children = [0, 1].map(() => Bun.spawn([process.execPath, worker, dir, "20"]));
  const codes = await Promise.all(children.map((child) => child.exited));
  expect(codes).toEqual([0, 0]);
  const seqs = readHistory(dir).map((event) => event.seq);
  expect(seqs).toHaveLength(40);
  expect(new Set(seqs).size).toBe(40);
  expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
});

test("redacts paths and credential-shaped values", () => {
  const dir = mkdtempSync(join(tmpdir(), "history-"));
  appendHistory(dir, input({
    session: "/home/alice/session token=secret",
    cwd: "/home/alice/project"
  }), { now: T0 });
  const event = readHistory(dir)[0];
  expect(event.sessionHash).toMatch(/^[a-f0-9]{12}$/);
  expect(event.repoHash).toMatch(/^[a-f0-9]{12}$/);
  expect(JSON.stringify(event)).not.toContain("/home/alice");
  expect(JSON.stringify(event)).not.toContain("token=secret");
});

test("removes monthly files older than 180 days", () => {
  const dir = mkdtempSync(join(tmpdir(), "history-"));
  mkdirSync(join(dir, "history"), { recursive: true });
  const old = join(dir, "history", "2026-05.jsonl");
  writeFileSync(old, "");
  appendHistory(dir, input(), { now: T0 });
  expect(existsSync(old)).toBe(false);
});

test("returns a write error instead of throwing", () => {
  const dir = mkdtempSync(join(tmpdir(), "history-"));
  writeFileSync(join(dir, "history"), "not a directory");
  expect(appendHistory(dir, input(), { now: T0 })).toMatchObject({ ok: false });
});

test("does not append past the per-file cap", () => {
  const dir = mkdtempSync(join(tmpdir(), "history-"));
  expect(appendHistory(dir, input(), { now: T0, maxBytes: 1 })).toMatchObject({
    ok: false,
    error: "history-file-full"
  });
});
```

`test/history-worker.mjs` 是并发测试使用的子进程：

```js
import { appendHistory } from "../lib/history.mjs";

const [dir, rawCount] = process.argv.slice(2);
const count = Number(rawCount);
for (let index = 0; index < count; index += 1) {
  const result = appendHistory(dir, {
    event: "codex-precompact-allow",
    agent: "codex",
    session: "shared-session",
    cwd: "/tmp/project",
    cause: "context-churn",
    decision: "allow",
    metrics: {}
  });
  if (!result.ok) process.exit(1);
}
```

- [ ] **步骤 2：运行测试并确认失败**

运行：`bun test test/history.test.mjs`
预期：失败，因为 `../lib/history.mjs` 不存在。

- [ ] **步骤 3：实现 `lib/history.mjs`**

使用 `history/.seq.lock` 和 `openSync(..., "wx")`，重试 2 秒，并在 `finally` 中释放。读写 `history/seq.json`，格式为 `{ "seq": number }`；通过临时文件写入后 rename。用 SHA-256 哈希 `session` 和 `cwd`，截断为 12 个十六进制字符，追加一行规范 JSON，并删除超过 180 天的按月文件。锁超时、文件已满或任何 I/O 错误都返回 `{ ok: false, error }`。绝不抛出异常。

- [ ] **步骤 4：运行测试并确认通过**

运行：`bun test test/history.test.mjs`
预期：通过。

- [ ] **步骤 5：运行完整测试套件并提交**

```bash
bun test
git add lib/history.mjs test/history.test.mjs test/history-worker.mjs
git commit -m "feat(history): add durable monthly ledger"
```

### 任务 2（T-2）：从两条 hook 路径写入 history

**文件：**
- 修改：`bin/codex-precompact.mjs`
- 修改：`breaker.hooks.mjs`
- 测试：`test/history-hooks.test.mjs`

**接口：**
- 消费：来自任务 1 的 `appendHistory(dir, input)`。
- 产出：为 `codex-precompact-allow`、`codex-precompact-warn`、`codex-precompact-block`、`codex-precompact-recovery`、`warn`、`trip` 和 `recovery` 写入 history 行；不新增 hook 导出。

- [ ] **步骤 1：编写会失败的集成测试**

```js
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processRequest } from "../breaker.hooks.mjs";
import { readHistory } from "../lib/history.mjs";

const prompt =
  "Your task is to create a detailed summary of the conversation so far, paying close attention to the user's explicit requests.";
const body = () => ({ model: "test/model", messages: [{ role: "user", content: prompt }] });

test("gateway warn and trip are recorded without changing decisions", () => {
  const dir = mkdtempSync(join(tmpdir(), "history-hooks-"));
  const opts = { mode: "enforce", dataDir: dir, warnThreshold: 3, blockThreshold: 5 };
  const results = [];
  for (let index = 0; index < 5; index += 1) {
    results.push(processRequest(body(), {
      session: "session-1", agent: "codex", cwd: "/tmp/project"
    }, 1_000 + index * 30_000, opts));
  }
  expect(results[2].warned).toBe(true);
  expect(results[4].tripped).toBe(true);
  expect(readHistory(dir).map((event) => event.event)).toEqual(["warn", "trip"]);
});

test("gateway cooldown expiry records one recovery", () => {
  const dir = mkdtempSync(join(tmpdir(), "history-hooks-"));
  const opts = { mode: "enforce", dataDir: dir, warnThreshold: 3, blockThreshold: 5 };
  for (let index = 0; index < 5; index += 1) {
    processRequest(body(), {
      session: "session-1", agent: "codex", cwd: "/tmp/project"
    }, 1_000 + index * 30_000, opts);
  }
  processRequest(body(), {
    session: "session-1", agent: "codex", cwd: "/tmp/project"
  }, 2_000_000, opts);
  expect(readHistory(dir).filter((event) => event.event === "recovery")).toHaveLength(1);
});
```

- [ ] **步骤 2：运行测试并确认失败**

运行：`bun test test/history-hooks.test.mjs`
预期：失败，因为没有写入 history 行。

- [ ] **步骤 3：接入加法式 history 调用**

在现有 `appendEvent` 调用之后，把同一事件数据映射到 `appendHistory`。在 Codex 中，为放行的自动压缩写入 `allow`，为 warning 写入 `warn`，为被阻断的尝试写入 `block`，并在已知非可疑 refill 清除先前 `churnStreak` 时写入 `recovery`。在 gateway 中，在现有调用之后写入 `warn`/`trip`，并在 `tripUntil` 或 warning 宽限期到期时写入一条 `recovery`。在修改状态前捕获 recovery 布尔值。绝不 await、抛异常或改变现有返回值。

- [ ] **步骤 4：运行测试并确认通过**

运行：`bun test test/history-hooks.test.mjs test/breaker.test.mjs test/codex-precompact.test.mjs`
预期：通过；现有 hook 断言不变。

- [ ] **步骤 5：运行完整测试套件并提交**

```bash
bun test
git add bin/codex-precompact.mjs breaker.hooks.mjs test/history-hooks.test.mjs
git commit -m "feat(history): record hook decisions"
```

### 任务 3（T-3）：Review 状态、due 计算与 status

**文件：**
- 新建：`lib/review.mjs`
- 修改：`bin/breaker.mjs`
- 修改：`test/helpers.mjs`
- 测试：`test/review-status.test.mjs`

**接口：**
- 消费：`readHistory(dir)`。
- 产出：
  - `reviewStatePath(dir) -> string`
  - `loadReviewState(dir) -> ReviewState`
  - `saveReviewState(dir, state) -> void`
  - `computeReviewStatus({ events, state, now = Date.now() }) -> ReviewStatus`
  - `ReviewState`: `{ schemaVersion: 1, lastReviewedAt, lastReviewedSeq, lastNotifiedAt, currentSeq }`
  - `ReviewStatus`: `{ schemaVersion, currentSeq, lastReviewedSeq, lastReviewedAt, pending: { events, sessions, autoCompactions, warnings, blocks }, due, reasons, suggestedCommand }`

- [ ] **步骤 1：编写会失败的测试**

```js
import { describe, expect, test } from "bun:test";
import { computeReviewStatus } from "../lib/review.mjs";

const T0 = Date.parse("2026-12-02T10:00:00.000Z");
const state = (overrides = {}) => ({
  schemaVersion: 1, lastReviewedAt: null, lastReviewedSeq: 0,
  lastNotifiedAt: null, currentSeq: 0, ...overrides
});
const event = (seq, overrides = {}) => ({
  seq, at: new Date(T0 - seq * 1000).toISOString(), event: "codex-precompact-allow",
  agent: "codex", model: "test/model", sessionHash: `s${seq}`,
  repoHash: "r1", cause: "context-churn", policyVersion: 1,
  metrics: {}, decision: "allow", ...overrides
});

test("empty history is not due", () => {
  expect(computeReviewStatus({ events: [], state: state(), now: T0 })).toMatchObject({
    due: false,
    pending: { events: 0, sessions: 0, autoCompactions: 0, warnings: 0, blocks: 0 }
  });
});

test("one block is due", () => {
  const status = computeReviewStatus({
    events: [event(1, { decision: "block", event: "codex-precompact-block" })],
    state: state(), now: T0
  });
  expect(status.due).toBe(true);
  expect(status.reasons).toContain("block");
});

test("three sessions and fifty compactions are due", () => {
  const events = Array.from({ length: 50 }, (_, index) =>
    event(index + 1, { sessionHash: `s${index % 3}` }));
  expect(computeReviewStatus({ events, state: state(), now: T0 }).due).toBe(true);
});

test("events at or below lastReviewedSeq are not pending", () => {
  const status = computeReviewStatus({
    events: [event(1), event(2), event(3, { decision: "block" })],
    state: state({ lastReviewedSeq: 2 }), now: T0
  });
  expect(status.pending.events).toBe(1);
  expect(status.pending.blocks).toBe(1);
});
```

- [ ] **步骤 2：运行测试并确认失败**

运行：`bun test test/review-status.test.mjs`
预期：失败，因为 `lib/review.mjs` 不存在。

- [ ] **步骤 3：实现 due/status 与 CLI**

严格按照 RFC 公式实现：`blocks >= 1`，或 `sessions >= 3` 且满足 `autoCompactions >= 50`、`warnings >= 10` 或 `daysSince(lastReviewedAt) >= 14`。只统计 `seq > lastReviewedSeq` 的 pending；`sessions` 是唯一 `sessionHash` 数量，`autoCompactions` 包含 allow/warn/block 行，`warnings` 使用 `decision === "warn"`，`blocks` 使用 `decision === "block"`。将 `daysSince(null)` 视为 0，因此空状态保持 not due。按稳定顺序 `block`、`auto-compactions`、`warnings`、`days` 返回 `reasons`。`--json` 打印 `ReviewStatus` 对象；人类可读输出打印一行，以 `review: due` 或 `review: not due` 开头。在 `test/helpers.mjs` 中新增 `runCli(args, configDir)`，使用 `spawn(process.execPath, ["bin/breaker.mjs", ...args])`。

```js
export function runCli(args, configDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["bin/breaker.mjs", ...args], {
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...process.env, XDG_CONFIG_HOME: configDir },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(`cli exited ${code}: ${stderr || stdout}`));
      else resolve(stdout.trim());
    });
  });
}
```

- [ ] **步骤 4：运行测试并确认通过**

运行：`bun test test/review-status.test.mjs`
预期：通过，包括空 history 和旧 watermark 场景。

- [ ] **步骤 5：运行完整测试套件并提交**

```bash
bun test
git add lib/review.mjs bin/breaker.mjs test/helpers.mjs test/review-status.test.mjs
git commit -m "feat(review): add deterministic due status"
```

### 任务 4（T-4）：Review export 与 bundle 契约

**文件：**
- 修改：`lib/review.mjs`
- 修改：`bin/breaker.mjs`
- 新建：`test/fixtures/bundle-v1.json`
- 测试：`test/review-export.test.mjs`

**接口：**
- 消费：筛选后的 `HistoryEvent[]`、checkpoint 证据和 `ReviewState`。
- 产出：
  - `buildReviewBundle({ events, checkpoints, state, now, since, session, maxBytes = 2 * 1024 * 1024 }) -> ReviewBundle`
  - `computeBundleHash(bundle) -> string`
  - `ReviewBundle`：RFC v1 字段，外加可选的 `truncated: { events, checkpoints }`
  - `bundleId` 是规范正文 hash 的前 12 个十六进制字符；正文排除 `bundleId`、`bundleHash` 和 `generatedAt`

- [ ] **步骤 1：编写会失败的 bundle 测试**

```js
import { describe, expect, test } from "bun:test";
import { buildReviewBundle, computeBundleHash } from "../lib/review.mjs";

const events = [
  { seq: 2, at: "2026-12-02T10:01:00.000Z", event: "codex-precompact-warn",
    agent: "codex", model: "test/model", sessionHash: "s1", repoHash: "r1",
    cause: "context-churn", policyVersion: 1, metrics: { refillRatio: 6 }, decision: "warn" },
  { seq: 1, at: "2026-12-02T10:00:00.000Z", event: "codex-precompact-allow",
    agent: "codex", model: "test/model", sessionHash: "s1", repoHash: "r1",
    cause: "context-churn", policyVersion: 1, metrics: {}, decision: "allow" }
];

test("same input has the same hash and stable order", () => {
  const first = buildReviewBundle({ events, checkpoints: [], state: { currentSeq: 2 }, now: 1 });
  const second = buildReviewBundle({ events, checkpoints: [], state: { currentSeq: 2 }, now: 2 });
  expect(first.events.map((event) => event.seq)).toEqual([1, 2]);
  expect(computeBundleHash(first)).toBe(computeBundleHash(second));
  expect(first.throughSeq).toBe(2);
  expect(first.bundleId).toHaveLength(12);
});

test("truncation keeps newest events and records the loss", () => {
  const bundle = buildReviewBundle({
    events: Array.from({ length: 20 }, (_, index) => ({ ...events[0], seq: index + 1 })),
    checkpoints: [], state: { currentSeq: 20 }, now: 1, maxBytes: 512
  });
  expect(bundle.truncated.events).toBeGreaterThan(0);
  expect(bundle.events.at(-1).seq).toBe(20);
});
```

- [ ] **步骤 2：运行测试并确认失败**

运行：`bun test test/review-export.test.mjs`
预期：失败，因为缺少 `buildReviewBundle`。

- [ ] **步骤 3：实现规范导出与 CLI**

使用稳定键 JSON stringifier。`window.from` 从第一个纳入的事件（或 `since`）构建，`window.to` 从最后一个纳入的事件构建，绝不用 `now`；`generatedAt` 是唯一易变字段。先用不含 `bundleId`、`bundleHash` 和 `generatedAt` 的规范正文计算 `bundleId`；再对包含 `bundleId`、但不含 `bundleHash` 和 `generatedAt` 的 bundle 计算 `bundleHash`。用 `redactHistoryText` 脱敏 checkpoint 文本，按 `seq` 排序 events，按 `eventSeq`、再按 `id` 排序 checkpoints。根据纳入的事件构建 counts。如果超过 `maxBytes`，先丢弃最旧 events，再丢弃最旧 checkpoints，记录 `truncated`，然后重新计算。向 `bin/breaker.mjs` 添加 `review export [--since] [--session] [--out]`；默认输出到 stdout，`--out` 写入一个 JSON 文件。

- [ ] **步骤 4：运行测试并确认通过**

运行：`bun test test/review-export.test.mjs`
预期：通过，包括稳定 hash、脱敏和截断。

- [ ] **步骤 5：运行完整测试套件并提交**

```bash
bun test
git add lib/review.mjs bin/breaker.mjs test/review-export.test.mjs test/fixtures/bundle-v1.json
git commit -m "feat(review): export stable review bundles"
```

### 任务 5（T-5）：确定性 review summary

**文件：**
- 修改：`lib/review.mjs`
- 修改：`bin/breaker.mjs`
- 新建：`test/fixtures/summary-v1.md`
- 测试：`test/review-summary.test.mjs`

**接口：**
- 消费：`ReviewBundle`。
- 产出：`renderReviewSummary(bundle) -> string`

- [ ] **步骤 1：编写会失败的 summary 测试**

```js
import { describe, expect, test } from "bun:test";
import { renderReviewSummary } from "../lib/review.mjs";

const headings = [
  "## 触发摘要", "## 证据", "## 最可能发生了什么",
  "## 为什么这算低产出", "## 下一步", "## 不要再整读的文件", "## 不确定性"
];

test("renders all seven sections without an external agent", () => {
  const markdown = renderReviewSummary({ events: [], checkpoints: [], counts: {} });
  for (const heading of headings) expect(markdown).toContain(heading);
});

test("missing evidence is explicit, not invented", () => {
  const markdown = renderReviewSummary({ events: [], checkpoints: [], counts: {} });
  expect(markdown).toContain("unknown");
  expect(markdown).not.toContain("verified");
});
```

- [ ] **步骤 2：运行测试并确认失败**

运行：`bun test test/review-summary.test.mjs`
预期：失败，因为缺少 `renderReviewSummary`。

- [ ] **步骤 3：实现七章节渲染器**

对缺失的 metrics、checkpoint 路径和 cause 使用 `unknown`。只提及 bundle 中存在的证据。除非存在 block 事件，否则不得声称发生过 block。添加 `review summary [--bundle <path>]`；没有 `--bundle` 时，从当前 history 构建 bundle。

- [ ] **步骤 4：运行测试并确认通过**

运行：`bun test test/review-summary.test.mjs`
预期：通过。

- [ ] **步骤 5：运行完整测试套件并提交**

```bash
bun test
git add lib/review.mjs bin/breaker.mjs test/review-summary.test.mjs test/fixtures/summary-v1.md
git commit -m "feat(review): render deterministic summaries"
```

### 任务 6（T-6）：Review submit、校验与存储

**文件：**
- 修改：`lib/review.mjs`
- 修改：`bin/breaker.mjs`
- 测试：`test/review-submit.test.mjs`

**接口：**
- 消费：`ReviewBundle` 和外部 `Review`。
- 产出：
  - `validateReview(review, bundle) -> { ok: true } | { ok: false, errors: string[] }`
  - `submitReview({ dir, review, bundle, state, now = Date.now() }) -> { ok: true, files, state } | { ok: false, errors }`
  - `Review`：RFC v1 字段；允许的顶层键严格为 `schemaVersion`、`bundleId`、`bundleHash`、`throughSeq`、`author`、`generatedAt`、`summary`、`findings`、`recommendations`、`unknowns`、`markdown`
  - `MAX_REVIEW_MARKDOWN = 20_000`

- [ ] **步骤 1：编写会失败的 submit 测试**

```js
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildReviewBundle, computeReviewStatus, submitReview } from "../lib/review.mjs";

const event = (seq) => ({
  seq, at: new Date(Date.UTC(2026, 11, 2, 10, 0, seq)).toISOString(),
  event: "codex-precompact-allow", agent: "codex", model: "test/model",
  sessionHash: "s1", repoHash: "r1", cause: "context-churn",
  policyVersion: 1, metrics: {}, decision: "allow"
});

function fixture(events = []) {
  const dir = mkdtempSync(join(tmpdir(), "review-submit-"));
  const bundle = buildReviewBundle({
    events, checkpoints: [], state: { currentSeq: events.at(-1)?.seq ?? 0 }, now: 1
  });
  const review = {
    schemaVersion: 1, bundleId: bundle.bundleId, bundleHash: bundle.bundleHash,
    throughSeq: bundle.throughSeq, author: { agent: "codex", model: "test/model" },
    generatedAt: "2026-12-02T10:10:00.000Z", summary: "ok", findings: [],
    recommendations: [], unknowns: [], markdown: "# Review"
  };
  return { dir, bundle, review };
}

test("valid review writes json and markdown and advances the watermark", () => {
  const { dir, bundle, review } = fixture();
  const result = submitReview({ dir, review, bundle, now: Date.parse("2026-12-02T10:11:00Z") });
  expect(result.ok).toBe(true);
  expect(existsSync(result.files.json)).toBe(true);
  expect(existsSync(result.files.markdown)).toBe(true);
  expect(result.state.lastReviewedSeq).toBe(0);
});

test("bad hash, unknown evidence, and bad confidence are rejected", () => {
  const { dir, bundle, review } = fixture();
  expect(submitReview({ dir, review: { ...review, bundleHash: "sha256:bad" }, bundle }).ok).toBe(false);
  expect(submitReview({ dir, review: { ...review, findings: [{ claim: "x", evidence: ["event:99"], confidence: "high" }] }, bundle }).ok).toBe(false);
  expect(submitReview({ dir, review: { ...review, findings: [{ claim: "x", evidence: [], confidence: "certain" }] }, bundle }).ok).toBe(false);
});

test("an old bundle does not clear newer pending events", () => {
  const { dir, bundle, review } = fixture([event(5)]);
  const allEvents = [event(5), event(6)];
  const state = { schemaVersion: 1, lastReviewedSeq: 0, lastReviewedAt: null, lastNotifiedAt: null, currentSeq: 6 };
  const result = submitReview({ dir, review, bundle, state });
  expect(result.ok).toBe(true);
  expect(result.state.lastReviewedSeq).toBe(5);
  expect(computeReviewStatus({ events: allEvents, state: result.state, now: Date.now() }).pending.events).toBe(1);
});
```

- [ ] **步骤 2：运行测试并确认失败**

运行：`bun test test/review-submit.test.mjs`
预期：失败，因为缺少 `validateReview` 和 `submitReview`。

- [ ] **步骤 3：实现校验与本地存储**

校验所有允许的键、类型、schema version、`bundleId`、`bundleHash`、`throughSeq`、author 对象、confidence 枚举、证据 ID（`event:<seq>` 或 `checkpoint:<id>`）、recommendation 形状、unknown 字符串和 Markdown 长度。在数据目录下写入 `reviews/<ISO-with-dashes>-<bundleId>.json` 和 `.md`。仅当提交的 `throughSeq` 大于当前值时才更新 `lastReviewedSeq`；将 `lastReviewedAt` 更新为 `now`。绝不执行任何字段。添加 `review submit <review.json> --bundle <bundle.json>`。

- [ ] **步骤 4：运行测试并确认通过**

运行：`bun test test/review-submit.test.mjs`
预期：通过，包括拒绝坏输入和保留 watermark。

- [ ] **步骤 5：运行完整测试套件并提交**

```bash
bun test
git add lib/review.mjs bin/breaker.mjs test/review-submit.test.mjs
git commit -m "feat(review): validate and store reviews"
```

### 任务 7（T-7）：Schema 文档与端到端回环

**文件：**
- 新建：`docs/review-schema.md`
- 修改：`README.md`
- 修改：`docs/development.md`
- 测试：`test/review-e2e.test.mjs`

**接口：**
- 消费：任务 3–6 的 CLI 命令。
- 产出：已文档化的 v1 契约，以及一个通过的 `status → export → submit → status` 测试。

- [ ] **步骤 1：编写会失败的端到端测试**

```js
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./helpers.mjs";

test("export, submit, and status clear due", async () => {
  const dir = mkdtempSync(join(tmpdir(), "review-e2e-"));
  const exported = await runCli(["review", "export"], dir);
  const bundle = JSON.parse(exported);
  const review = {
    schemaVersion: 1, bundleId: bundle.bundleId, bundleHash: bundle.bundleHash,
    throughSeq: bundle.throughSeq, author: { agent: "codex", model: "test/model" },
    generatedAt: new Date().toISOString(), summary: "ok", findings: [],
    recommendations: [], unknowns: [], markdown: "# Review"
  };
  const reviewPath = join(dir, "review.json");
  const bundlePath = join(dir, "bundle.json");
  await Bun.write(bundlePath, exported);
  await Bun.write(reviewPath, JSON.stringify(review));
  const submitted = JSON.parse(await runCli(["review", "submit", reviewPath, "--bundle", bundlePath], dir));
  expect(submitted.ok).toBe(true);
  expect(JSON.parse(await runCli(["review", "status", "--json"], dir)).due).toBe(false);
});
```

- [ ] **步骤 2：运行测试并确认失败**

运行：`bun test test/review-e2e.test.mjs`
预期：失败，直到 CLI 和文档接好。

- [ ] **步骤 3：编写 schema 与链接**

文档化 `HistoryEvent`、`ReviewBundle`、`Review`、`ReviewState`、`ReviewStatus`、命令示例、错误码、脱敏、2 MiB 截断和信任边界。添加 README 文档链接，并更新 `docs/development.md` 的模块表。

- [ ] **步骤 4：运行测试并确认通过**

运行：`bun test test/review-e2e.test.mjs`
预期：通过；最终 `due` 为 `false`。

- [ ] **步骤 5：运行完整测试套件并提交**

```bash
bun test
git add docs/review-schema.md README.md docs/development.md test/review-e2e.test.mjs
git commit -m "docs(review): document the v1 external contract"
```

## Phase 验收

```bash
bun test test/history.test.mjs test/history-hooks.test.mjs \
  test/review-status.test.mjs test/review-export.test.mjs \
  test/review-summary.test.mjs test/review-submit.test.mjs test/review-e2e.test.mjs
bun test
```

预期：所有专项测试通过；完整套件 0 失败，且测试数不少于 86。另运行：

```bash
XDG_CONFIG_HOME="$(mktemp -d)" bun bin/breaker.mjs review status --json
```

预期：输出可解析 JSON，空 history 下 `due: false`，不写入 transcript 或 prompt。

## 偏差台账

| ID | 日期 | 类型 | 证据 | 决策 | 记录为 | 状态 |
| --- | --- | --- | --- | --- | --- | --- |

## 修订历史

| 版本 | 日期 | 变更 | 原因 | 批准人 |
| --- | --- | --- | --- | --- |
| 1 | 2026-12-02 | 初始 Phase 1 计划 | 将 RFC 转为可执行计划 | 待 owner 批准 |
| 2 | 2026-12-02 | 增加 OQ-6/OQ-7，覆盖 hook 范围和 recovery | 防止静默解释 | 待 owner 批准 |
| 3 | 2026-12-02 | 转为任务优先、带接口和 TDD 步骤的实施计划 | 让每个切片可独立执行 | 待 owner 批准 |

## 自检

- 规格覆盖：T-1/T-2 覆盖 history 和 recovery；T-3/T-4/T-5/T-6 覆盖 status、export、summary 和 submit；T-7 覆盖 schema 文档和回环。
- 步骤扫描：每个任务都有失败测试、实现、通过测试、完整套件和提交。
- 类型一致性：`HistoryEvent`、`ReviewStatus`、`ReviewBundle`、`ReviewState` 和 `Review` 各定义一次并复用。
- 复核重点：并发、恶意输入、陈旧 watermark、泄漏和确定性都有对应的任务测试。
