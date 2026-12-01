import { describe, expect, test } from "bun:test";
import {
  MARKER,
  addAdvisory,
  detectCompaction,
  hasMarker,
  stripMarker
} from "../lib/detect.mjs";

const claudePrompt =
  "Your task is to create a detailed summary of the conversation so far, paying close attention to the user's explicit requests.";

describe("detectCompaction", () => {
  test("Claude Code chat compaction prompt", () => {
    const body = { messages: [{ role: "user", content: claudePrompt }] };
    expect(detectCompaction(body, { query: claudePrompt }).compact).toBe(true);
  });

  test("Anthropic system prompt", () => {
    const body = {
      system: "You are a helpful AI assistant tasked with summarizing conversations.",
      messages: [{ role: "user", content: "Please write a detailed summary of the conversation above." }]
    };
    expect(detectCompaction(body, {}).compact).toBe(true);
  });

  test("Responses instructions", () => {
    const body = {
      instructions: "Create a detailed summary of the conversation so far.",
      input: [{ role: "user", content: "go" }]
    };
    expect(detectCompaction(body, {}).compact).toBe(true);
  });

  test("Gemini systemInstruction", () => {
    const body = {
      systemInstruction: { parts: [{ text: "请总结以上对话，保留关键约束。" }] },
      contents: [{ role: "user", parts: [{ text: "继续" }] }]
    };
    expect(detectCompaction(body, {}).compact).toBe(true);
  });

  test("compact path", () => {
    expect(detectCompaction({}, { path: "/v1/responses/compact" }).compact).toBe(true);
  });

  test("Codex compaction_trigger in responses input", () => {
    const body = {
      model: "gpt-6-sol",
      input: [
        { type: "message", role: "user", content: "remember this" },
        { type: "compaction_trigger" }
      ]
    };
    const result = detectCompaction(body, { path: "/v1/responses" });
    expect(result.compact).toBe(true);
    expect(result.reason).toBe("compaction_trigger");
  });

  test("Codex CONTEXT CHECKPOINT COMPACTION ask", () => {
    const body = {
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "You are performing a CONTEXT CHECKPOINT COMPACTION. Summarize the session." }]
        }
      ]
    };
    expect(detectCompaction(body, {}).reason).toBe("agent-ask");
  });

  const agentSystems = [
    ["OpenCode", "You are a context summarization agent. Produce the summary."],
    ["Pi", "You are a context summarization assistant. Summarize the conversation."],
    ["Gemini CLI", "You are a specialized system component responsible for distilling chat history into a structured XML <state_snapshot> of the conversation."],
    ["Qwen Code", "You are the component that summarizes a conversation when its context window is about to overflow."],
    ["Minis", "You are a context compaction engine. Your summary will REPLACE the original messages in the conversation context window."],
    ["Kimi Code", "You are a helpful assistant that compacts conversation context."],
    ["Alma", "You are compacting a long conversation so it can continue WITHOUT losing context."],
    ["Alma update", "You are UPDATING an existing conversation summary with new activity so the conversation can continue WITHOUT losing context."]
  ];

  for (const [name, system] of agentSystems) {
    test(`${name} compaction system prompt`, () => {
      const body = { system, messages: [{ role: "user", content: "continue" }] };
      const result = detectCompaction(body, { query: "continue" });
      expect(result.compact).toBe(true);
      expect(result.reason).toBe("agent-system");
    });
  }

  const agentAsks = [
    ["Kimi Code", "You are now given a task to compact this conversation context."],
    ["Minis", "Compact this conversation into a context summary:\n...\nEND OF CONVERSATION TO COMPACT."],
    ["Alma merge", "Merge the previous summary with the new conversation."],
    ["Alma full", "Here is the full conversation to compact."],
    ["DeepSeek Harness", "You are now acting as a compaction engine for this AI coding assistant."]
  ];

  for (const [name, ask] of agentAsks) {
    test(`${name} compaction ask`, () => {
      const body = { messages: [{ role: "user", content: ask }] };
      const result = detectCompaction(body, { query: ask });
      expect(result.compact).toBe(true);
      expect(result.reason).toBe("agent-ask");
    });
  }

  test("a normal request mentioning a summary is not compaction", () => {
    const body = {
      messages: [{ role: "user", content: "summarize this function and fix the bug" }]
    };
    expect(detectCompaction(body, { query: body.messages[0].content }).compact).toBe(false);
  });

  test("a compaction ask far into a long normal message is not compaction", () => {
    const body = {
      messages: [
        {
          role: "user",
          content: `${"x".repeat(3000)}\nYour task is to create a detailed summary of the conversation so far`
        }
      ]
    };
    expect(detectCompaction(body, {}).compact).toBe(false);
  });

  test("title generation is not compaction", () => {
    const body = { messages: [{ role: "user", content: "generate a short title" }] };
    expect(detectCompaction(body, { path: "/v1/title", query: body.messages[0].content }).compact).toBe(false);
  });
});

describe("marker", () => {
  test("adds, detects and strips the marker from a system message", () => {
    const body = { messages: [{ role: "user", content: "hi" }] };
    expect(addAdvisory(body, "stop", MARKER)).toBe(true);
    expect(hasMarker(body)).toBe(true);
    expect(body.messages[0].content).toContain(MARKER);
    expect(stripMarker(body)).toBe(true);
    expect(hasMarker(body)).toBe(false);
    expect(body.messages[0].content).toBe("stop");
  });

  test("adds the note to Anthropic system as an array", () => {
    const body = { system: [{ type: "text", text: "base" }], messages: [] };
    expect(addAdvisory(body, "stop", "", "anthropic")).toBe(true);
    expect(body.system[0].text).toBe("stop");
  });
});
