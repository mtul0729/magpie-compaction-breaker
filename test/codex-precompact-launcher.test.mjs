import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const launcher = fileURLToPath(new URL("../bin/codex-precompact.cmd", import.meta.url));

function run(payload, env = {}) {
  const result = spawnSync("/bin/sh", [launcher], {
    input: JSON.stringify(payload),
    env: {
      ...process.env,
      HOME: scratch(),
      COMPACTION_BREAKER_MAGPIE_URL: "http://127.0.0.1:1",
      COMPACTION_BREAKER_USAGE_TIMEOUT_MS: "100",
      ...env
    },
    encoding: "utf8"
  });
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout.trim());
}

function event(session) {
  return {
    session_id: session,
    trigger: "auto",
    hook_event_name: "PreCompact",
    transcript_path: "/tmp/transcript.jsonl",
    cwd: "/tmp/project"
  };
}

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);

function scratch() {
  return mkdtempSync(join(tmpdir(), "compaction-breaker-launcher-"));
}

function stateOf(configDir, session) {
  const state = JSON.parse(
    readFileSync(join(configDir, "magpie", "compaction-breaker", "state.json"), "utf8")
  );
  return state.sessions[`precompact:${session}`];
}

describe("codex-precompact launcher", () => {
  test("runs the breaker with the runtime that is on PATH", () => {
    const home = scratch();
    const env = { XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, COMPACTION_BREAKER_NOW: String(NOW) };
    expect(run(event("launcher-bun"), env).continue).toBe(true);
    expect(run(event("launcher-bun"), env).continue).toBe(true);
    expect(run(event("launcher-bun"), env).continue).toBe(true);
    expect(run(event("launcher-bun"), env).continue).toBe(true);
    expect(run(event("launcher-bun"), env).continue).toBe(true);
    expect(stateOf(home, "launcher-bun").compactionTimes).toHaveLength(5);
  });

  test("uses magpie's own Bun before anything on PATH", () => {
    const home = scratch();
    writeShim(join(home, "magpie", "bun", "1.4.3"), process.execPath);
    const env = {
      PATH: join(scratch(), "empty"),
      XDG_CONFIG_HOME: home,
      XDG_CACHE_HOME: home,
      COMPACTION_BREAKER_NOW: String(NOW)
    };
    expect(run(event("launcher-magpie"), env).continue).toBe(true);
    expect(run(event("launcher-magpie"), env).continue).toBe(true);
    expect(run(event("launcher-magpie"), env).continue).toBe(true);
    expect(run(event("launcher-magpie"), env).continue).toBe(true);
    expect(run(event("launcher-magpie"), env).continue).toBe(true);
    expect(stateOf(home, "launcher-magpie").compactionTimes).toHaveLength(5);
  });

  test("follows magpie's current Bun version", () => {
    const home = scratch();
    writeShim(join(home, "magpie", "bun", "1.4.2"), process.execPath);
    writeShim(join(home, "magpie", "bun", "1.4.3"), "/bin/false");
    writeFileSync(
      join(home, "magpie", "bun", "state.json"),
      JSON.stringify({ current: "1.4.2", previous: "1.4.3" })
    );
    const env = {
      PATH: join(scratch(), "empty"),
      XDG_CONFIG_HOME: scratch(),
      XDG_CACHE_HOME: home,
      COMPACTION_BREAKER_NOW: String(NOW)
    };
    expect(run(event("launcher-current"), env).continue).toBe(true);
    expect(run(event("launcher-current"), env).continue).toBe(true);
    expect(run(event("launcher-current"), env).continue).toBe(true);
    expect(run(event("launcher-current"), env).continue).toBe(true);
    expect(run(event("launcher-current"), env).continue).toBe(true);
    expect(stateOf(env.XDG_CONFIG_HOME, "launcher-current").compactionTimes).toHaveLength(5);
  });

  test("uses magpie's Bun under bun/musl on a musl Linux", () => {
    const home = scratch();
    writeShim(join(home, "magpie", "bun", "musl", "1.4.3"), process.execPath);
    const env = {
      PATH: join(scratch(), "empty"),
      XDG_CONFIG_HOME: home,
      XDG_CACHE_HOME: home,
      COMPACTION_BREAKER_NOW: String(NOW)
    };
    expect(run(event("launcher-musl"), env).continue).toBe(true);
    expect(run(event("launcher-musl"), env).continue).toBe(true);
    expect(run(event("launcher-musl"), env).continue).toBe(true);
    expect(run(event("launcher-musl"), env).continue).toBe(true);
    expect(run(event("launcher-musl"), env).continue).toBe(true);
    expect(stateOf(home, "launcher-musl").compactionTimes).toHaveLength(5);
  });

  test("lets COMPACTION_BREAKER_BUN override everything", () => {
    const home = scratch();
    const override = join(scratch(), "magpie-bun");
    writeFileSync(override, `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
    chmodSync(override, 0o755);
    writeShim(join(home, "magpie", "bun", "1.4.3"), "/bin/false");
    const env = {
      PATH: join(scratch(), "empty"),
      XDG_CONFIG_HOME: home,
      XDG_CACHE_HOME: home,
      COMPACTION_BREAKER_BUN: override,
      COMPACTION_BREAKER_NOW: String(NOW)
    };
    expect(run(event("launcher-override"), env).continue).toBe(true);
    expect(run(event("launcher-override"), env).continue).toBe(true);
    expect(run(event("launcher-override"), env).continue).toBe(true);
    expect(run(event("launcher-override"), env).continue).toBe(true);
    expect(run(event("launcher-override"), env).continue).toBe(true);
    expect(stateOf(home, "launcher-override").compactionTimes).toHaveLength(5);
  });

  test("falls back to node when bun is missing", () => {
    const bin = scratch();
    writeFileSync(join(bin, "node"), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
    chmodSync(join(bin, "node"), 0o755);
    const result = run(event("launcher-node"), {
      PATH: bin,
      XDG_CONFIG_HOME: scratch(),
      XDG_CACHE_HOME: scratch(),
      COMPACTION_BREAKER_NOW: String(NOW)
    });
    expect(result.continue).toBe(true);
  });

  test("allows compaction when no runtime exists", () => {
    const result = run(event("launcher-none"), {
      PATH: join(scratch(), "empty"),
      XDG_CONFIG_HOME: scratch(),
      XDG_CACHE_HOME: scratch()
    });
    expect(result).toEqual({ continue: true });
  });

  test("allows compaction when magpie's current Bun cannot run", () => {
    const home = scratch();
    writeShim(join(home, "magpie", "bun", "1.4.3"), "/bin/false");
    const result = run(event("launcher-magpie-broken"), {
      PATH: join(scratch(), "empty"),
      XDG_CONFIG_HOME: scratch(),
      XDG_CACHE_HOME: home
    });
    expect(result).toEqual({ continue: true });
  });

  test("allows compaction when the runtime refuses to start", () => {
    const bin = scratch();
    writeFileSync(join(bin, "bun"), "#!/bin/sh\nexit 3\n");
    chmodSync(join(bin, "bun"), 0o755);
    const result = run(event("launcher-broken"), {
      PATH: bin,
      XDG_CONFIG_HOME: scratch(),
      XDG_CACHE_HOME: scratch()
    });
    expect(result).toEqual({ continue: true });
  });
});

function writeShim(versionDir, target) {
  mkdirSync(versionDir, { recursive: true });
  const file = join(versionDir, "magpie-bun");
  writeFileSync(file, `#!/bin/sh\nexec "${target}" "$@"\n`);
  chmodSync(file, 0o755);
}
