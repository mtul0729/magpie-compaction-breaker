import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkVersionBump } from "../scripts/version-guard.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));
const guard = fileURLToPath(new URL("../scripts/version-guard.mjs", import.meta.url));
const dirs = [];

function write(root, file, text) {
  const target = join(root, file);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
}

function git(root, args) {
  return execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com"
    }
  }).trim();
}

function commit(root, message) {
  git(root, ["-c", "commit.gpgsign=false", "add", "-A"]);
  git(root, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", message]);
}

function bump(root, version) {
  write(root, "package.json", JSON.stringify({ name: "x", version }, null, 2));
  write(root, ".codex-plugin/plugin.json", JSON.stringify({ version }, null, 2));
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "version-guard-"));
  dirs.push(dir);
  git(dir, ["init", "-q", "-b", "main"]);
  write(dir, "package.json", JSON.stringify({ name: "x", version: "0.1.0" }, null, 2));
  write(dir, ".codex-plugin/plugin.json", JSON.stringify({ version: "0.1.0" }, null, 2));
  write(dir, "lib/a.mjs", "export const value = 1;\n");
  write(dir, "README.md", "# x\n");
  commit(dir, "initial");
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("version bump guard", () => {
  test("fails when committed runtime code changes without a bump", () => {
    const dir = fixture();
    write(dir, "lib/a.mjs", "export const value = 2;\n");
    commit(dir, "runtime");

    const result = checkVersionBump({ cwd: dir, env: {}, committedOnly: true });
    expect(result.ok).toBe(false);
    expect(result.current).toBe("0.1.0");
    expect(result.runtime).toContain("lib/a.mjs");
  });

  test("passes when runtime code changes with a bump", () => {
    const dir = fixture();
    write(dir, "lib/a.mjs", "export const value = 2;\n");
    bump(dir, "0.1.1");
    commit(dir, "runtime with bump");

    const result = checkVersionBump({ cwd: dir, env: {}, committedOnly: true });
    expect(result.ok).toBe(true);
  });

  test("committed-only ignores a bump that is not committed", () => {
    const dir = fixture();
    write(dir, "lib/a.mjs", "export const value = 2;\n");
    commit(dir, "runtime");
    bump(dir, "0.1.1");

    const result = checkVersionBump({ cwd: dir, env: {}, committedOnly: true });
    expect(result.ok).toBe(false);
    expect(result.current).toBe("0.1.0");
  });

  test("ignores docs and tests", () => {
    const dir = fixture();
    write(dir, "README.md", "# x\n\nmore\n");
    write(dir, "test/a.test.mjs", "// test\n");
    commit(dir, "docs");

    const result = checkVersionBump({ cwd: dir, env: {}, committedOnly: true });
    expect(result.ok).toBe(true);
  });

  test("catches uncommitted runtime changes", () => {
    const dir = fixture();
    write(dir, "lib/a.mjs", "export const value = 3;\n");

    const result = checkVersionBump({ cwd: dir, env: {} });
    expect(result.ok).toBe(false);
  });

  test("the CLI exits 1 when a bump is missing", () => {
    const dir = fixture();
    write(dir, "lib/a.mjs", "export const value = 4;\n");
    commit(dir, "runtime");

    const result = Bun.spawnSync([process.execPath, guard, "--committed"], { cwd: dir });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("Bump package.json");
  });

  test("the repository itself has a version bump for its runtime changes", () => {
    const result = checkVersionBump({ cwd: repo, env: {} });
    expect(result.ok).toBe(true);
  });
});
