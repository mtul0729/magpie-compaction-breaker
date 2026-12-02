import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MARKER, hasMarker, systemText } from "../lib/detect.mjs";
import { onRequest, processRequest } from "../breaker.hooks.mjs";
import { onRequest as middleware } from "../breaker.middleware.js";
import { pluginVersion } from "../lib/version.mjs";

const prompt =
  "Your task is to create a detailed summary of the conversation so far, paying close attention to the user's explicit requests.";

function body() {
  return { model: "test/model", messages: [{ role: "user", content: prompt }] };
}

function ctx(session = "session-1") {
  return {
    session,
    agent: "codex",
    caller: { agent: "codex" },
    cwd: "/tmp/project",
    path: "/v1/responses",
    protocol: "responses",
    model: "test/model",
    query: prompt
  };
}

function options(dir, mode = "advisory") {
  return {
    mode,
    threshold: 3,
    minSecondsBetween: 120,
    fastWindowMinutes: 10,
    minNormalTurns: 1,
    cooldownMinutes: 30,
    maxRejects: 1,
    rejectStatus: 409,
    dataDir: dir,
    captureQuery: false
  };
}

describe("breaker state machine", () => {
  test("three fast compactions warn without blocking", () => {
    const dir = mkdtempSync(join(tmpdir(), "breaker-"));
    const opts = options(dir, "enforce");

    expect(processRequest(body(), ctx(), 1_000, opts).tripped).toBe(false);
    expect(processRequest(body(), ctx(), 31_000, opts).tripped).toBe(false);

    const third = body();
    const result = processRequest(third, ctx(), 61_000, opts);
    expect(result.warned).toBe(true);
    expect(result.tripped).toBe(false);
    expect(result.session.fastStreak).toBe(3);
    expect(result.session.pluginVersion).toBe(pluginVersion());
    expect(existsSync(result.session.lastCheckpoint)).toBe(true);
    expect(readFileSync(result.session.lastCheckpoint, "utf8")).toContain("Compaction breaker warning");
    expect(readFileSync(result.session.lastCheckpoint, "utf8")).toContain(
      `plugin version: ${pluginVersion()}`
    );
    expect(systemText(third)).toContain("[compaction-breaker]");
    expect(systemText(third)).toContain("This is a warning, not a block");
    expect(hasMarker(third)).toBe(false);
  });

  test("the fifth fast compaction blocks and writes a blocked checkpoint", () => {
    const dir = mkdtempSync(join(tmpdir(), "breaker-"));
    const opts = options(dir, "enforce");
    const results = [];

    for (let i = 0; i < 5; i += 1) {
      const request = body();
      results.push({ request, result: processRequest(request, ctx(), 1_000 + i * 30_000, opts) });
    }

    expect(results[2].result.warned).toBe(true);
    expect(results[2].result.tripped).toBe(false);
    expect(hasMarker(results[2].request)).toBe(false);

    expect(results[3].result.warned).toBe(false);
    expect(results[3].result.tripped).toBe(false);
    expect(hasMarker(results[3].request)).toBe(false);

    expect(results[4].result.tripped).toBe(true);
    expect(hasMarker(results[4].request)).toBe(true);
    expect(readFileSync(results[4].result.session.lastCheckpoint, "utf8")).toContain(
      "Compaction breaker blocked"
    );
  });

  test("normal turns between compactions prevent a trip", () => {
    const dir = mkdtempSync(join(tmpdir(), "breaker-"));
    const opts = options(dir);
    let now = 1_000;

    for (let i = 0; i < 5; i += 1) {
      processRequest(body(), ctx(), now, opts);
      now += 1_000;
      const normal = { messages: [{ role: "user", content: `new request ${i}` }] };
      const normalCtx = { ...ctx(), query: normal.messages[0].content };
      processRequest(normal, normalCtx, now, opts);
      now += 5 * 60 * 1000;
    }

    const status = processRequest(body(), ctx(), now, opts);
    expect(status.tripped).toBe(false);
    expect(status.session.fastStreak).toBeLessThan(3);
  });

  test("a compaction after a long idle gap starts a new streak", () => {
    const dir = mkdtempSync(join(tmpdir(), "breaker-"));
    const opts = options(dir);

    processRequest(body(), ctx(), 1_000, opts);
    processRequest(body(), ctx(), 31_000, opts);
    const later = processRequest(body(), ctx(), 2 * 60 * 60 * 1000, opts);
    expect(later.tripped).toBe(false);
    expect(later.session.fastStreak).toBe(1);
  });

  test("ignoreAgents leaves no state", () => {
    const dir = mkdtempSync(join(tmpdir(), "breaker-"));
    const opts = { ...options(dir), ignoreAgents: ["codex"] };
    const result = processRequest(body(), ctx(), 1_000, opts);
    expect(result.session).toBe(null);
    expect(existsSync(join(dir, "state.json"))).toBe(false);
  });

  test("enforce marks the tripping compaction and suppresses after maxRejects", () => {
    const dir = mkdtempSync(join(tmpdir(), "breaker-"));
    const opts = options(dir, "enforce");

    processRequest(body(), ctx(), 1_000, opts);
    processRequest(body(), ctx(), 31_000, opts);
    processRequest(body(), ctx(), 61_000, opts);
    processRequest(body(), ctx(), 91_000, opts);

    const fifth = body();
    const tripped = processRequest(fifth, ctx(), 121_000, opts);
    expect(tripped.tripped).toBe(true);
    expect(hasMarker(fifth)).toBe(true);

    const retry = body();
    const suppressed = processRequest(retry, ctx(), 151_000, opts);
    expect(suppressed.session.suppressed).toBe(true);
    expect(hasMarker(retry)).toBe(false);
  });

  test("default options enforce instead of observe", async () => {
    const dir = mkdtempSync(join(tmpdir(), "breaker-"));
    const options = { dataDir: dir };

    await onRequest(body(), { ...ctx(), options }, 1_000);
    await onRequest(body(), { ...ctx(), options }, 31_000);
    await onRequest(body(), { ...ctx(), options }, 61_000);
    await onRequest(body(), { ...ctx(), options }, 91_000);
    const fifth = await onRequest(body(), { ...ctx(), options }, 121_000);

    expect(hasMarker(fifth)).toBe(true);
  });

  test("advisory warns and never marks the request", () => {
    const dir = mkdtempSync(join(tmpdir(), "breaker-"));
    const opts = options(dir, "advisory");

    processRequest(body(), ctx(), 1_000, opts);
    processRequest(body(), ctx(), 31_000, opts);
    const third = body();
    const warned = processRequest(third, ctx(), 61_000, opts);
    expect(warned.warned).toBe(true);
    expect(warned.tripped).toBe(false);
    expect(hasMarker(third)).toBe(false);
    expect(systemText(third)).toContain("[compaction-breaker]");
    expect(systemText(third)).toContain("This is a warning");

    processRequest(body(), ctx(), 91_000, opts);
    const fifth = body();
    expect(processRequest(fifth, ctx(), 121_000, opts).tripped).toBe(true);
    expect(hasMarker(fifth)).toBe(false);
    expect(systemText(fifth)).toContain("kept compacting after a warning");
  });

  test("Codex compaction_trigger warns at three and blocks at five", () => {
    const dir = mkdtempSync(join(tmpdir(), "breaker-"));
    const opts = options(dir, "enforce");
    const triggerBody = () => ({ input: [{ type: "message", role: "user", content: "go on" }, { type: "compaction_trigger" }] });
    const triggerCtx = { ...ctx(), query: "go on" };

    processRequest(triggerBody(), triggerCtx, 1_000, opts);
    processRequest(triggerBody(), triggerCtx, 31_000, opts);
    const third = triggerBody();
    expect(processRequest(third, triggerCtx, 61_000, opts).warned).toBe(true);
    expect(hasMarker(third)).toBe(false);
    processRequest(triggerBody(), triggerCtx, 91_000, opts);
    const fifth = triggerBody();
    expect(processRequest(fifth, triggerCtx, 121_000, opts).tripped).toBe(true);
    expect(hasMarker(fifth)).toBe(true);
  });

  test("a new compaction item counts as a compaction", () => {
    const dir = mkdtempSync(join(tmpdir(), "breaker-"));
    const opts = options(dir, "advisory");
    const withItem = (seal) => ({
      input: [
        { type: "message", role: "user", content: "go on" },
        { type: "compaction", encrypted_content: seal }
      ]
    });

    const first = processRequest(withItem("seal-1"), ctx(), 1_000, opts);
    expect(first.session.fastStreak).toBe(0);

    processRequest(withItem("seal-2"), ctx(), 31_000, opts);
    processRequest(withItem("seal-3"), ctx(), 61_000, opts);
    const fourth = processRequest(withItem("seal-4"), ctx(), 91_000, opts);
    expect(fourth.warned).toBe(true);
    expect(fourth.tripped).toBe(false);
    expect(fourth.session.fastStreak).toBe(3);

    const fifth = processRequest(withItem("seal-5"), ctx(), 121_000, opts);
    expect(fifth.tripped).toBe(false);
    expect(fifth.session.fastStreak).toBe(4);

    const sixth = processRequest(withItem("seal-6"), ctx(), 151_000, opts);
    expect(sixth.tripped).toBe(true);
    expect(sixth.session.fastStreak).toBe(5);

    const same = processRequest(withItem("seal-6"), ctx(), 181_000, opts);
    expect(same.tripped).toBe(false);
  });

  test("a normal request after an item trip is not marked", () => {
    const dir = mkdtempSync(join(tmpdir(), "breaker-"));
    const opts = options(dir, "enforce");
    const withItem = (seal) => ({
      input: [
        { type: "message", role: "user", content: "go on" },
        { type: "compaction", encrypted_content: seal }
      ]
    });

    processRequest(withItem("seal-1"), ctx(), 1_000, opts);
    processRequest(withItem("seal-2"), ctx(), 31_000, opts);
    processRequest(withItem("seal-3"), ctx(), 61_000, opts);
    expect(processRequest(withItem("seal-4"), ctx(), 91_000, opts).warned).toBe(true);
    processRequest(withItem("seal-5"), ctx(), 121_000, opts);
    expect(processRequest(withItem("seal-6"), ctx(), 151_000, opts).tripped).toBe(true);

    const normal = { input: [{ type: "message", role: "user", content: "next turn" }] };
    processRequest(normal, { ...ctx(), query: "next turn" }, 181_000, opts);
    expect(hasMarker(normal)).toBe(false);
  });

  test("an expired warning is cleared and warns again instead of blocking", () => {
    const dir = mkdtempSync(join(tmpdir(), "breaker-"));
    const opts = { ...options(dir, "enforce"), warnThreshold: 2, blockThreshold: 3 };
    const base = 1_000;

    expect(processRequest(body(), ctx(), base, opts).warned).toBe(false);
    expect(processRequest(body(), ctx(), base + 30_000, opts).warned).toBe(true);

    const afterGrace = processRequest(body(), ctx(), base + 30_000 + 11 * 60 * 1000, opts);
    expect(afterGrace.session.fastStreak).toBe(1);
    expect(afterGrace.warned).toBe(false);
    expect(afterGrace.tripped).toBe(false);

    const again = processRequest(body(), ctx(), base + 60_000 + 11 * 60 * 1000, opts);
    expect(again.warned).toBe(true);
    expect(again.tripped).toBe(false);
  });
});

describe("middleware", () => {
  test("rejects a marked compaction request", () => {
    const body = { messages: [{ role: "system", content: `${MARKER}\nstop` }, { role: "user", content: prompt }] };
    const rejected = middleware(body, {
      options: { mode: "enforce", threshold: 3, rejectStatus: 409 },
      path: "/v1/responses",
      query: prompt,
      reject: (status, message) => ({ status, message })
    });
    expect(rejected.status).toBe(409);
    expect(rejected.message).toContain("compaction-breaker");
  });

  test("strips the marker from a normal request", () => {
    const body = {
      messages: [
        { role: "system", content: `${MARKER}\nkeep going` },
        { role: "user", content: "fix the bug" }
      ]
    };
    const returned = middleware(body, {
      options: { mode: "advisory" },
      path: "/v1/responses",
      query: "fix the bug",
      reject: () => {
        throw new Error("must not reject");
      }
    });
    expect(returned).toBe(body);
    expect(hasMarker(body)).toBe(false);
    expect(body.messages[0].content).toBe("keep going");
  });

  test("rejects a marked Responses request", () => {
    const body = {
      instructions: `${MARKER}\nstop`,
      input: [{ type: "message", role: "user", content: "go" }, { type: "compaction_trigger" }]
    };
    const rejected = middleware(body, {
      options: { mode: "enforce", threshold: 3, rejectStatus: 409 },
      path: "/v1/responses",
      reject: (status, message) => ({ status, message })
    });
    expect(rejected.status).toBe(409);
  });

  test("does not mark or reject anything in advisory mode", () => {
    const body = {
      messages: [
        { role: "system", content: `${MARKER}\nadvisory` },
        { role: "user", content: prompt }
      ]
    };
    const returned = middleware(body, {
      options: { mode: "advisory" },
      path: "/v1/messages",
      reject: () => {
        throw new Error("must not reject");
      }
    });
    expect(returned).toBe(body);
    expect(hasMarker(body)).toBe(false);
  });
});
