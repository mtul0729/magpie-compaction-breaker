import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, loadState, saveState, writeCheckpoint } from "../lib/store.mjs";
import { pluginVersion } from "../lib/version.mjs";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const manifest = JSON.parse(
  readFileSync(new URL("../.codex-plugin/plugin.json", import.meta.url), "utf8")
);

describe("plugin version disclosure", () => {
  test("reads the installed package version", () => {
    expect(pluginVersion()).toBe(pkg.version);
  });

  test("keeps the plugin manifest version in sync", () => {
    expect(manifest.version).toBe(pkg.version);
  });

  test("stamps events and state with the plugin version", () => {
    const dir = mkdtempSync(join(tmpdir(), "version-"));

    appendEvent(dir, { at: "2026-01-01T00:00:00.000Z", event: "test" });
    const event = JSON.parse(readFileSync(join(dir, "events.jsonl"), "utf8").trim());
    expect(event.pluginVersion).toBe(pkg.version);

    const state = loadState(dir);
    saveState(dir, state);
    expect(loadState(dir).pluginVersion).toBe(pkg.version);
  });

  test("stamps checkpoints with the plugin version", () => {
    const dir = mkdtempSync(join(tmpdir(), "version-"));
    const file = writeCheckpoint(dir, { agent: "codex", session: "s", stage: "warning" });
    expect(readFileSync(file, "utf8")).toContain(`- plugin version: ${pkg.version}`);
  });
});
