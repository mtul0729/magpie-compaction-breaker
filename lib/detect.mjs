export const MARKER = "[[magpie-compaction-breaker:trip]]";

// The prompts agents use to ask for a compaction. This mirrors magpie's own
// detection (internal/gateway/compacting.go), so a request magpie recognizes as
// compaction is recognized here too. Systems are matched as a prefix.
export const COMPACT_SYSTEMS = [
  "You are a helpful AI assistant tasked with summarizing conversations.",
  "You are a context summarization agent.",
  "You are a context summarization assistant.",
  "You are a specialized system component responsible for distilling chat history into a structured XML <state_snapshot>",
  "You are the component that summarizes a conversation when its context window is about to overflow.",
  "You are a context compaction engine. Your summary will REPLACE the original messages in the conversation context window.",
  "You are a helpful assistant that compacts conversation context.",
  "You are compacting a long conversation so it can continue WITHOUT losing context.",
  "You are UPDATING an existing conversation summary with new activity so the conversation can continue WITHOUT losing context."
];

// Asks live in the last user message. `opens` marks an agent that sends the
// conversation ahead of the ask, so the ask is not near the start.
export const COMPACT_ASKS = [
  { ask: "Your task is to create a detailed summary of the conversation so far" },
  { ask: "You are performing a CONTEXT CHECKPOINT COMPACTION." },
  { ask: "You are now given a task to compact this conversation context" },
  { ask: "END OF CONVERSATION TO COMPACT.", opens: "Compact this conversation into a context summary:" },
  { ask: "Merge the previous summary with the new conversation." },
  { ask: "Here is the full conversation to compact." },
  { ask: "You are now acting as a compaction engine for this AI coding assistant." }
];

const LEAD = 2000;

const DEFAULT_PATTERNS = [
  /\b(?:write|create|produce|generate)\s+(?:a\s+)?(?:detailed|concise|thorough|complete)?\s*summary\s+of\s+(?:the\s+)?(?:conversation|chat|session)\b/i,
  /\bsummar(?:y|ize|ise)\s+(?:the\s+)?(?:conversation|chat|session)\s+(?:so\s+far|above|up\s+to\s+now)\b/i,
  /\byour\s+task\s+is\s+to\s+(?:create|write|produce)\s+(?:a\s+)?(?:detailed\s+)?summary\b/i,
  /\bcreate\s+(?:a\s+)?(?:detailed\s+)?summary\s+of\s+(?:the\s+)?(?:conversation|chat|session)\b/i,
  /总结(?:一下)?(?:以上|上述|这段|当前)?(?:的)?对话/,
  /压缩(?:一下)?(?:以上|上述|这段|当前)?(?:的)?对话/,
  /对话(?:内容)?(?:的)?(?:详细)?总结/
];

const TITLE_PATTERNS = [
  /\b(?:generate|create|write)\s+(?:a\s+)?(?:short\s+)?title\b/i,
  /\bconversation\s+title\b/i
];

export function isTitleRequest(body, ctx = {}) {
  const path = String(ctx.path || "");
  if (/\/title\b|generate[-_]?title|conversation[-_]?title/i.test(path)) return true;
  const query = typeof ctx.query === "string" ? ctx.query : lastUserText(body, ctx);
  return TITLE_PATTERNS.some((pattern) => pattern.test(query));
}

function leads(text, needle, lead = LEAD) {
  const index = String(text || "").indexOf(needle);
  return index >= 0 && index <= lead;
}

function hasCompactionTrigger(body) {
  if (!Array.isArray(body.input)) return false;
  return body.input.some((item) => Boolean(item) && typeof item === "object" && item.type === "compaction_trigger");
}

// Codex compactions are handled inside magpie before hooks run, so the
// compaction request itself is invisible here. Its result is not: later turns
// carry the sealed summary as a `compaction` item. A new one marks a compaction
// that happened since the last request.
export function compactionItemFingerprint(body) {
  if (!body || !Array.isArray(body.input)) return "";
  for (let i = body.input.length - 1; i >= 0; i -= 1) {
    const item = body.input[i];
    if (!item || typeof item !== "object" || item.type !== "compaction") continue;
    if (typeof item.id === "string" && item.id) return item.id;
    if (typeof item.encrypted_content === "string" && item.encrypted_content) return item.encrypted_content;
  }
  return "";
}

function matchesCompactSystem(text) {
  const system = String(text || "").trimStart();
  if (!system) return false;
  return COMPACT_SYSTEMS.some((prompt) => system.startsWith(prompt));
}

function matchesCompactAsk(text) {
  const ask = String(text || "");
  if (!ask.trim()) return false;
  for (const entry of COMPACT_ASKS) {
    if (entry.opens) {
      if (ask.trimStart().startsWith(entry.opens) && ask.includes(entry.ask)) return true;
    } else if (leads(ask, entry.ask)) {
      return true;
    }
  }
  return false;
}

function textOfContent(content, depth = 0) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content) || depth > 3) return "";
  const parts = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
      continue;
    }
    if (!block || typeof block !== "object") continue;
    if (typeof block.text === "string") parts.push(block.text);
    if (typeof block.content === "string") parts.push(block.content);
    else if (Array.isArray(block.content)) parts.push(textOfContent(block.content, depth + 1));
    if (typeof block.input === "string") parts.push(block.input);
  }
  return parts.join("\n");
}

export function lastUserText(body, ctx = {}) {
  if (!body || typeof body !== "object") return typeof ctx.query === "string" ? ctx.query : "";

  if (Array.isArray(body.messages)) {
    for (let i = body.messages.length - 1; i >= 0; i -= 1) {
      const message = body.messages[i];
      if (message && message.role === "user") return textOfContent(message.content);
    }
  }

  if (typeof body.input === "string") return body.input;
  if (Array.isArray(body.input)) {
    for (let i = body.input.length - 1; i >= 0; i -= 1) {
      const item = body.input[i];
      if (item && item.role === "user") return textOfContent(item.content) || item.text || "";
    }
  }

  if (Array.isArray(body.contents)) {
    for (let i = body.contents.length - 1; i >= 0; i -= 1) {
      const content = body.contents[i];
      if (!content || content.role !== "user") continue;
      const parts = Array.isArray(content.parts) ? content.parts : [];
      return parts.map((part) => (part && typeof part.text === "string" ? part.text : "")).join("\n");
    }
  }

  return typeof ctx.query === "string" ? ctx.query : "";
}

export function systemText(body) {
  if (!body || typeof body !== "object") return "";
  const parts = [];

  if (typeof body.instructions === "string") parts.push(body.instructions);
  if (typeof body.system === "string") parts.push(body.system);
  if (Array.isArray(body.system)) {
    for (const block of body.system) {
      if (typeof block === "string") parts.push(block);
      else if (block && typeof block.text === "string") parts.push(block.text);
    }
  }
  if (body.systemInstruction) {
    if (typeof body.systemInstruction === "string") parts.push(body.systemInstruction);
    else if (Array.isArray(body.systemInstruction.parts)) {
      for (const part of body.systemInstruction.parts) {
        if (part && typeof part.text === "string") parts.push(part.text);
      }
    }
  }
  if (Array.isArray(body.messages)) {
    for (const message of body.messages) {
      if (message && (message.role === "system" || message.role === "developer")) {
        parts.push(textOfContent(message.content));
      }
    }
  }
  if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (item && (item.role === "system" || item.role === "developer")) {
        parts.push(textOfContent(item.content) || item.text || "");
      }
    }
  }

  return parts.join("\n");
}

export function patternsFrom(options = {}) {
  const patterns = [...DEFAULT_PATTERNS];
  if (!Array.isArray(options.patterns)) return patterns;
  for (const pattern of options.patterns) {
    if (typeof pattern !== "string" || !pattern.trim()) continue;
    try {
      patterns.push(new RegExp(pattern, "i"));
    } catch {
      // A bad user pattern must not disable the built-in ones.
    }
  }
  return patterns;
}

export function detectCompaction(body, ctx = {}, options = {}) {
  if (!body || typeof body !== "object") return { compact: false, reason: "no-body" };

  if (
    body.compact === true ||
    body.metadata?.compaction === true ||
    body.metadata?.compact === true ||
    body.purpose === "compaction" ||
    body.task === "compaction"
  ) {
    return { compact: true, reason: "flag" };
  }

  if (hasCompactionTrigger(body)) return { compact: true, reason: "compaction_trigger" };

  const path = String(ctx.path || "");
  if (/(?:^|[/:_-])compact(?:$|[/:_-])/i.test(path) || /\/compact\b/i.test(path)) {
    return { compact: true, reason: "path" };
  }

  if (isTitleRequest(body, ctx)) return { compact: false, reason: "title" };

  const system = systemText(body);
  if (matchesCompactSystem(system)) return { compact: true, reason: "agent-system" };

  const user = lastUserText(body, ctx);
  if (matchesCompactAsk(user)) return { compact: true, reason: "agent-ask" };

  for (const pattern of patternsFrom(options)) {
    const systemMatch = pattern.exec(system);
    if (systemMatch && systemMatch.index <= LEAD) {
      return { compact: true, reason: `pattern:${pattern.source}` };
    }
    const userMatch = pattern.exec(user);
    if (userMatch && userMatch.index <= LEAD) {
      return { compact: true, reason: `pattern:${pattern.source}` };
    }
  }
  return { compact: false, reason: "none" };
}

function prefixWithNote(body, note, protocol = "") {
  const text = note;

  if (typeof body.instructions === "string" || (protocol === "responses" && !body.system && !body.systemInstruction)) {
    body.instructions = body.instructions ? `${text}\n\n${body.instructions}` : text;
    return true;
  }

  if (body.systemInstruction) {
    if (typeof body.systemInstruction === "string") {
      body.systemInstruction = `${text}\n\n${body.systemInstruction}`;
    } else {
      body.systemInstruction.parts = body.systemInstruction.parts || [];
      body.systemInstruction.parts.unshift({ text });
    }
    return true;
  }

  if (body.system !== undefined) {
    if (typeof body.system === "string") body.system = `${text}\n\n${body.system}`;
    else if (Array.isArray(body.system)) body.system.unshift({ type: "text", text });
    else body.system = text;
    return true;
  }

  if (protocol === "anthropic" && Array.isArray(body.messages)) {
    body.system = text;
    return true;
  }

  if (Array.isArray(body.messages)) {
    const first = body.messages[0];
    if (first && (first.role === "system" || first.role === "developer")) {
      if (typeof first.content === "string") first.content = `${text}\n\n${first.content}`;
      else if (Array.isArray(first.content)) first.content.unshift({ type: "text", text });
      else first.content = text;
    } else {
      body.messages.unshift({ role: "system", content: text });
    }
    return true;
  }

  if (Array.isArray(body.contents)) {
    body.systemInstruction = { parts: [{ text }] };
    return true;
  }

  return false;
}

export function addAdvisory(body, note, marker = "", protocol = "") {
  if (hasMarker(body)) return false;
  return prefixWithNote(body, marker ? `${marker}\n${note}` : note, protocol);
}

function systemFields(body) {
  const fields = [];
  if (typeof body.instructions === "string") fields.push([body, "instructions"]);
  if (typeof body.system === "string") fields.push([body, "system"]);
  if (Array.isArray(body.system)) {
    for (const block of body.system) {
      if (block && typeof block.text === "string") fields.push([block, "text"]);
    }
  }
  if (body.systemInstruction) {
    if (typeof body.systemInstruction === "string") fields.push([body, "systemInstruction"]);
    else if (Array.isArray(body.systemInstruction.parts)) {
      for (const part of body.systemInstruction.parts) {
        if (part && typeof part.text === "string") fields.push([part, "text"]);
      }
    }
  }
  if (Array.isArray(body.messages)) {
    for (const message of body.messages) {
      if (!message || (message.role !== "system" && message.role !== "developer")) continue;
      if (typeof message.content === "string") fields.push([message, "content"]);
      else if (Array.isArray(message.content)) {
        for (const block of message.content) {
          if (block && typeof block.text === "string") fields.push([block, "text"]);
        }
      }
    }
  }
  if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (!item || (item.role !== "system" && item.role !== "developer")) continue;
      if (typeof item.content === "string") fields.push([item, "content"]);
      else if (Array.isArray(item.content)) {
        for (const block of item.content) {
          if (block && typeof block.text === "string") fields.push([block, "text"]);
        }
      }
    }
  }
  return fields;
}

export function hasMarker(body) {
  if (!body || typeof body !== "object") return false;
  return systemFields(body).some(([holder, key]) => holder[key].includes(MARKER));
}

export function stripMarker(body) {
  if (!body || typeof body !== "object") return false;
  let changed = false;
  for (const [holder, key] of systemFields(body)) {
    if (!holder[key].includes(MARKER)) continue;
    holder[key] = holder[key].replaceAll(`${MARKER}\n`, "").replaceAll(MARKER, "");
    changed = true;
  }
  return changed;
}
