import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const launcher = fileURLToPath(new URL("../bin/codex-precompact", import.meta.url));

function run(payload, env = {}) {
  const result = spawnSync("/bin/sh", [launcher], {
    input: JSON.stringify(payload),
    env: { ...process.env, ...env },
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

describe("codex-precompact launcher", () => {
  test("runs the breaker with the runtime that is on PATH", () => {
    const home = scratch();
    const env = { XDG_CONFIG_HOME: home, COMPACTION_BREAKER_NOW: String(NOW) };
    expect(run(event("launcher-bun"), env).continue).toBe(true);
    expect(run(event("launcher-bun"), env).continue).toBe(true);
    expect(run(event("launcher-bun"), env).continue).toBe(false);
  });

  test("falls back to node when bun is missing", () => {
    const bin = scratch();
    writeFileSync(join(bin, "node"), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
    chmodSync(join(bin, "node"), 0o755);
    const result = run(event("launcher-node"), {
      PATH: bin,
      XDG_CONFIG_HOME: scratch(),
      COMPACTION_BREAKER_NOW: String(NOW)
    });
    expect(result.continue).toBe(true);
  });

  test("allows compaction when no runtime exists", () => {
    const result = run(event("launcher-none"), {
      PATH: join(scratch(), "empty"),
      XDG_CONFIG_HOME: scratch()
    });
    expect(result).toEqual({ continue: true });
  });

  test("allows compaction when the runtime refuses to start", () => {
    const bin = scratch();
    writeFileSync(join(bin, "bun"), "#!/bin/sh\nexit 3\n");
    chmodSync(join(bin, "bun"), 0o755);
    const result = run(event("launcher-broken"), {
      PATH: bin,
      XDG_CONFIG_HOME: scratch()
    });
    expect(result).toEqual({ continue: true });
  });
});
