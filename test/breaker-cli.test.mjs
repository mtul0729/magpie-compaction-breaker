import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./helpers.mjs";

const pluginVersion = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8")
).version;

function createState(sessions = {}, events = []) {
  const root = mkdtempSync(join(tmpdir(), "breaker-cli-"));
  const dir = join(root, "magpie", "compaction-breaker");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "state.json"),
    `${JSON.stringify({ version: 1, sessions })}\n`
  );
  if (events.length) {
    writeFileSync(
      join(dir, "events.jsonl"),
      `${events.map((event) => JSON.stringify(event)).join("\n")}\n`
    );
  }
  return { root, dir };
}

describe("breaker CLI", () => {
  test("status prints sessions and plugin version", async () => {
    const now = Date.now();
    const checkpoint = "/tmp/session-a-checkpoint.md";
    const { root, dir } = createState({
      "session-a": {
        lastSeenAt: now,
        fastStreak: 4,
        tripCount: 2,
        normalTurnsSinceCompaction: 1,
        warnedAt: now,
        pluginVersion,
        lastCheckpoint: checkpoint
      }
    });

    const result = await runCli(["status"], root);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`data: ${dir}`);
    expect(result.stdout).toContain(`state: ${join(dir, "state.json")}`);
    expect(result.stdout).toContain(`plugin: ${pluginVersion}`);
    expect(result.stdout).toContain("WARNED");
    expect(result.stdout).toContain(`v${pluginVersion}`);
    expect(result.stdout).toContain(`checkpoint: ${checkpoint}`);
  });

  test("status explains that state has not been written yet", async () => {
    const root = mkdtempSync(join(tmpdir(), "breaker-cli-empty-"));

    const result = await runCli(["status"], root);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("no sessions recorded");
    expect(result.stdout).toContain("state file does not exist yet");
  });

  test("path prints the resolved data directory", async () => {
    const root = mkdtempSync(join(tmpdir(), "breaker-cli-path-"));

    const result = await runCli(["path"], root);

    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe(join(root, "magpie", "compaction-breaker"));
  });

  test("checkpoints lists only markdown files in sorted order", async () => {
    const { root, dir } = createState();
    const checkpoints = join(dir, "checkpoints");
    mkdirSync(checkpoints);
    writeFileSync(join(checkpoints, "2026-12-02-b.md"), "");
    writeFileSync(join(checkpoints, "2026-12-01-a.md"), "");
    writeFileSync(join(checkpoints, "notes.txt"), "");

    const result = await runCli(["checkpoints"], root);

    expect(result.code).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([
      join(checkpoints, "2026-12-01-a.md"),
      join(checkpoints, "2026-12-02-b.md")
    ]);
  });

  test("status --json returns stable session summaries", async () => {
    const now = Date.now();
    const { root } = createState({
      "session-a": {
        lastSeenAt: now,
        fastStreak: 4,
        tripCount: 2,
        normalTurnsSinceCompaction: 1,
        warnedAt: now,
        pluginVersion,
        lastCheckpoint: "/tmp/session-a.md"
      }
    });

    const result = await runCli(["status", "--json"], root);
    const data = JSON.parse(result.stdout);

    expect(result.code).toBe(0);
    expect(data.pluginVersion).toBe(pluginVersion);
    expect(data.stateExists).toBe(true);
    expect(data.sessions).toHaveLength(1);
    expect(data.sessions[0]).toMatchObject({
      key: "session-a",
      status: "warned",
      churnStreak: 4,
      tripCount: 2,
      normalTurnsSinceCompaction: 1,
      pluginVersion,
      lastCheckpoint: "/tmp/session-a.md"
    });
    expect(data.sessions[0].lastSeenAt).toBeString();
  });

  test("events filters by session, since, and limit", async () => {
    const { root } = createState({}, [
      {
        at: "2026-12-01T10:00:00.000Z",
        event: "codex-precompact-warn",
        agent: "codex",
        session: "session-a",
        fastStreak: 3,
        tripCount: 0,
        pluginVersion: "0.5.0"
      },
      {
        at: "2026-12-01T11:00:00.000Z",
        event: "codex-precompact-warn",
        agent: "codex",
        session: "session-a",
        fastStreak: 4,
        tripCount: 0,
        pluginVersion: "0.6.1"
      },
      {
        at: "2026-12-02T10:00:00.000Z",
        event: "codex-precompact-trip",
        agent: "codex",
        session: "session-b",
        fastStreak: 5,
        tripCount: 1,
        pluginVersion
      }
    ]);

    const result = await runCli(
      ["events", "--session", "session-a", "--since", "2026-12-01T10:30:00.000Z", "--json"],
      root
    );
    const events = JSON.parse(result.stdout);

    expect(result.code).toBe(0);
    expect(events).toHaveLength(1);
    expect(events[0].fastStreak).toBe(4);
  });

  test("events --limit keeps the most recent matching rows", async () => {
    const { root } = createState({}, [
      { at: "2026-12-01T10:00:00.000Z", event: "warn", session: "session-a" },
      { at: "2026-12-01T11:00:00.000Z", event: "warn", session: "session-b" },
      { at: "2026-12-01T12:00:00.000Z", event: "warn", session: "session-a" }
    ]);

    const result = await runCli(["events", "--limit", "1", "--json"], root);
    const events = JSON.parse(result.stdout);

    expect(result.code).toBe(0);
    expect(events).toHaveLength(1);
    expect(events[0].at).toBe("2026-12-01T12:00:00.000Z");
  });

  test("show prints the session and its matching events", async () => {
    const { root } = createState(
      {
        "session-a": {
          lastSeenAt: Date.now(),
          fastStreak: 3,
          warnedAt: Date.now(),
          pluginVersion
        }
      },
      [
        {
          at: "2026-12-01T10:00:00.000Z",
          event: "codex-precompact-warn",
          session: "session-a",
          fastStreak: 3,
          pluginVersion
        }
      ]
    );

    const result = await runCli(["show", "session-a"], root);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("session: session-a");
    expect(result.stdout).toContain("status: WARNED");
    expect(result.stdout).toContain("events: 1");
    expect(result.stdout).toContain("codex-precompact-warn");
  });

  test("show --json returns session state and events", async () => {
    const { root } = createState(
      { "session-a": { lastSeenAt: Date.now(), fastStreak: 3, pluginVersion } },
      [
        {
          at: "2026-12-01T10:00:00.000Z",
          event: "codex-precompact-warn",
          session: "session-a"
        }
      ]
    );

    const result = await runCli(["show", "session-a", "--json"], root);
    const data = JSON.parse(result.stdout);

    expect(result.code).toBe(0);
    expect(data.session.key).toBe("session-a");
    expect(data.session.churnStreak).toBe(3);
    expect(data.events).toHaveLength(1);
  });

  test("show prefers a tripped hook session over its gateway key", async () => {
    const now = Date.now();
    const { root } = createState({
      "session-a": { lastSeenAt: now - 60_000, pluginVersion },
      "precompact:session-a": {
        lastSeenAt: now,
        churnStreak: 2,
        tripCount: 1,
        tripUntil: now + 60_000,
        pluginVersion
      }
    });

    const result = await runCli(["show", "session-a"], root);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("session: precompact:session-a");
    expect(result.stdout).toContain("related: session-a");
    expect(result.stdout).toContain("status: TRIPPED");
  });

  test("show rejects an ambiguous session query", async () => {
    const { root } = createState({
      "session-a": { lastSeenAt: Date.now() },
      "session-b": { lastSeenAt: Date.now() }
    });

    const result = await runCli(["show", "session"], root);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("several sessions match session");
  });

  test("doctor reports healthy versions and hooks", async () => {
    const { root } = createState();
    const library = join(
      root,
      "magpie",
      "library",
      "plugins",
      "magpie-compaction-breaker"
    );
    mkdirSync(join(library, ".codex-plugin"), { recursive: true });
    writeFileSync(
      join(library, "package.json"),
      `${JSON.stringify({ version: pluginVersion })}\n`
    );
    writeFileSync(
      join(library, ".codex-plugin", "plugin.json"),
      `${JSON.stringify({ version: pluginVersion })}\n`
    );
    const codexHome = join(root, "codex");
    mkdirSync(codexHome, { recursive: true });
    const commands = [
      "codex-precompact.cmd",
      "codex-sessionstart.cmd",
      "codex-promptsubmit.cmd"
    ];
    writeFileSync(
      join(codexHome, "hooks.json"),
      `${JSON.stringify({
        hooks: Object.fromEntries(
          commands.map((command) => [
            command,
            [{ hooks: [{ type: "command", command: `/tmp/${command}` }] }]
          ])
        )
      })}\n`
    );

    const result = await runCli(["doctor", "--json"], root, { CODEX_HOME: codexHome });
    const data = JSON.parse(result.stdout);

    expect(result.code).toBe(0);
    expect(data.ok).toBe(true);
    expect(data.errors).toBe(0);
    expect(data.checks.find((check) => check.id === "library").status).toBe("ok");
    expect(data.checks.find((check) => check.id === "codex-hooks").status).toBe("ok");
  });

  test("doctor fails when the library copy is stale", async () => {
    const { root } = createState();
    const library = join(
      root,
      "magpie",
      "library",
      "plugins",
      "magpie-compaction-breaker"
    );
    mkdirSync(join(library, ".codex-plugin"), { recursive: true });
    writeFileSync(
      join(library, "package.json"),
      `${JSON.stringify({ version: "0.0.0" })}\n`
    );
    writeFileSync(
      join(library, ".codex-plugin", "plugin.json"),
      `${JSON.stringify({ version: "0.0.0" })}\n`
    );

    const result = await runCli(["doctor", "--json"], root, {
      CODEX_HOME: join(root, "codex")
    });
    const data = JSON.parse(result.stdout);

    expect(result.code).toBe(1);
    expect(data.ok).toBe(false);
    expect(data.checks.find((check) => check.id === "library").status).toBe("error");
  });

  test("reset clears the matching session and saves state", async () => {
    const { root, dir } = createState({
      "session-a": {
        lastSeenAt: Date.now(),
        fastStreak: 4,
        churnStreak: 3,
        attemptTimes: [1],
        compactionTimes: [2],
        warnedAt: 3,
        warnCount: 1,
        warnInjectedAt: 4,
        blockedAt: 5,
        blockedCount: 1,
        blockInjectedAt: 6,
        tripUntil: 7,
        compactionsSeen: 8,
        suppressed: true
      }
    });

    const result = await runCli(["reset", "session-a"], root);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("reset session-a");
    const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
    expect(state.sessions["session-a"]).toMatchObject({
      fastStreak: 0,
      churnStreak: 0,
      attemptTimes: [],
      compactionTimes: [],
      warnedAt: 0,
      warnCount: 0,
      warnInjectedAt: 0,
      blockedAt: 0,
      blockedCount: 0,
      blockInjectedAt: 0,
      tripUntil: 0,
      compactionsSeen: 0,
      suppressed: false
    });
  });

  test("reset requires a session argument", async () => {
    const root = mkdtempSync(join(tmpdir(), "breaker-cli-reset-"));

    const result = await runCli(["reset"], root);

    expect(result.code).toBe(2);
    expect(result.stderr).toContain("usage: breaker reset <session|--all>");
  });

  test("an unknown command exits with usage", async () => {
    const root = mkdtempSync(join(tmpdir(), "breaker-cli-unknown-"));

    const result = await runCli(["unknown"], root);

    expect(result.code).toBe(2);
    expect(result.stderr).toContain(
      "usage: breaker [status|checkpoints|events|show|doctor|path|reset <session|--all>]"
    );
  });
});
