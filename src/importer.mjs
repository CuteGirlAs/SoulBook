// src/importer.mjs
// SoulBook v2 — Universal Chat Log Ingestion (zero-dependency, Node 22+ ESM)

import fs from "node:fs";
import path from "node:path";

const CHAPTERS = ["01-people", "02-prefs", "03-memes", "04-knowledge"];
const SUPPORTED_EXTS = new Set([".json", ".jsonl", ".ndjson", ".txt", ".md", ".csv"]);

// ────────────────────────────────────────────────────────────────────────────
// Small utilities
// ────────────────────────────────────────────────────────────────────────────

function safeJsonParse(str) {
  try {
    return JSON.parse(str);
  } catch {
    return null;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function normalizeTs(v) {
  if (v == null) return null;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return null;
    // Heuristic: seconds epoch (< 1e12) vs ms epoch
    return v < 1e12 ? Math.round(v * 1000) : Math.round(v);
  }
  if (typeof v === "string") {
    const s = v.trim();
    if (!s) return null;
    if (/^\d+(\.\d+)?$/.test(s)) return normalizeTs(Number(s));
    const t = Date.parse(s);
    return Number.isNaN(t) ? s : t;
  }
  return null;
}

function extractText(content) {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const p of content) {
      if (typeof p === "string") {
        parts.push(p);
      } else if (p && typeof p === "object") {
        if (typeof p.text === "string") parts.push(p.text);
        else if (typeof p.content === "string") parts.push(p.content);
        else if (Array.isArray(p.content)) parts.push(extractText(p.content));
        // skip tool_use / tool_result / image blocks
      }
    }
    return parts.join("");
  }
  if (typeof content === "object") {
    if (content.parts !== undefined) return extractText(content.parts);
    if (typeof content.text === "string") return content.text;
    if (typeof content.content !== "undefined") return extractText(content.content);
    if (typeof content.message === "string") return content.message;
  }
  return "";
}

function classifySpeaker(s) {
  const sl = String(s || "").trim().toLowerCase().replace(/[\*_]/g, "");
  if (!sl) return "other";
  if (/^(用户|我|user|human|me|自己|q|问)$/.test(sl)) return "user";
  if (/^(ai|assistant|chatgpt|claude|bot|助手|机器人|gpt|a|答)$/.test(sl)) return "assistant";
  if (/(assistant|bot|claude|gpt|chatgpt|助手|机器人)/i.test(sl)) return "assistant";
  return "other";
}

function renderTurn(t) {
  const spk = t.speaker && t.speaker !== t.role ? t.speaker : "";
  return spk ? `[${t.role}] ${spk}: ${t.text}` : `[${t.role}] ${t.text}`;
}

// ────────────────────────────────────────────────────────────────────────────
// Format detection
// ────────────────────────────────────────────────────────────────────────────

export function detectFormat(filePath, rawText) {
  const ext = (filePath || "").toLowerCase().split(".").pop();
  const text = String(rawText ?? "").trim();
  if (!text) return "text";

  if (ext === "jsonl" || ext === "ndjson") return "jsonl";

  // Try whole-file JSON
  let parsed = null;
  if (ext === "json" || text[0] === "[" || text[0] === "{") {
    parsed = safeJsonParse(text);
  }
  if (parsed) {
    if (Array.isArray(parsed)) {
      if (parsed.some((c) => c && typeof c === "object" && "mapping" in c)) return "chatgpt";
      if (parsed.some((c) => c && typeof c === "object" && "chat_messages" in c)) return "claude";
      if (
        parsed.some(
          (c) => c && typeof c === "object" && ("role" in c || "sender" in c)
        )
      ) {
        return "jsonl";
      }
    }
    if (parsed.chat_messages) return "claude";
    if (parsed.mapping || parsed.conversations) return "chatgpt";
  }

  // JSONL by content
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length >= 2) {
    const sample = lines.slice(0, Math.min(8, lines.length));
    let jsonCount = 0;
    for (const l of sample) {
      const p = safeJsonParse(l);
      if (p && typeof p === "object") jsonCount++;
    }
    if (jsonCount >= 2 && jsonCount >= Math.ceil(sample.length * 0.7)) {
      return "jsonl";
    }
  }

  // WeChat timestamp signatures
  if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}[\sT]\d{1,2}:\d{2}(?::\d{2})?/m.test(text)) return "wechat";
  if (/^.+?\s+\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{2}(?::\d{2})?\s*$/m.test(text)) return "wechat";

  // CSV
  if (ext === "csv") return "wechat";

  return "text";
}

// ────────────────────────────────────────────────────────────────────────────
// ChatGPT parser
// ────────────────────────────────────────────────────────────────────────────

function parseChatGpt(parsed) {
  const conversations = Array.isArray(parsed)
    ? parsed
    : parsed && Array.isArray(parsed.conversations)
    ? parsed.conversations
    : parsed && parsed.mapping
    ? [parsed]
    : [];

  const turns = [];

  for (const conv of conversations) {
    if (!conv || typeof conv !== "object") continue;
    const mapping = conv.mapping;
    if (!mapping || typeof mapping !== "object") continue;

    let ordered = [];

    // Prefer active branch via current_node
    if (conv.current_node && mapping[conv.current_node]) {
      const chain = [];
      let node = mapping[conv.current_node];
      let depth = 0;
      while (node && depth < 10000) {
        chain.unshift(node);
        node = node.parent ? mapping[node.parent] : null;
        depth++;
      }
      ordered = chain;
    }

    // Fallback / supplement: DFS from root
    if (ordered.length <= 1) {
      ordered = [];
      const nodes = Object.values(mapping);
      const root = nodes.find((n) => n && !n.parent) || nodes[0];
      const visited = new Set();
      const visit = (node) => {
        if (!node || visited.has(node)) return;
        visited.add(node);
        ordered.push(node);
        const kids = Array.isArray(node.children) ? node.children : [];
        for (const cid of kids) visit(mapping[cid]);
      };
      if (root) visit(root);
    }

    for (const node of ordered) {
      const msg = node && node.message;
      if (!msg) continue;
      const role = msg.author && msg.author.role;
      if (role !== "user" && role !== "assistant") continue;

      const content = msg.content;
      if (content && content.content_type && /system|tether_quote/i.test(content.content_type)) {
        continue;
      }

      const text = extractText(content);
      if (!text || !text.trim()) continue;

      turns.push({
        role,
        speaker: role,
        text: text.trim(),
        ts: normalizeTs(msg.create_time),
      });
    }
  }

  return turns;
}

// ────────────────────────────────────────────────────────────────────────────
// Claude parser
// ────────────────────────────────────────────────────────────────────────────

function parseClaude(parsed) {
  let conversations = [];
  if (Array.isArray(parsed)) conversations = parsed;
  else if (parsed && parsed.chat_messages) conversations = [parsed];
  else if (parsed && Array.isArray(parsed.conversations)) conversations = parsed.conversations;
  else if (parsed && parsed.data) {
    if (Array.isArray(parsed.data)) conversations = parsed.data;
    else if (parsed.data.chat_messages) conversations = [parsed.data];
  }

  const turns = [];

  for (const conv of conversations) {
    if (!conv || typeof conv !== "object") continue;
    const messages = conv.chat_messages || conv.messages;
    if (!Array.isArray(messages)) continue;

    for (const m of messages) {
      if (!m || typeof m !== "object") continue;
      let role = m.sender || m.role;
      const roleStr = String(role || "").toLowerCase();
      if (roleStr === "human" || roleStr === "user") role = "user";
      else if (roleStr === "assistant" || roleStr === "ai" || roleStr === "model" || roleStr === "bot")
        role = "assistant";
      else continue;

      const text = extractText(m.text ?? m.content);
      if (!text || !text.trim()) continue;

      turns.push({
        role,
        speaker: m.sender || m.role || role,
        text: text.trim(),
        ts: normalizeTs(m.created_at ?? m.create_time ?? m.timestamp),
      });
    }
  }

  return turns;
}

// ────────────────────────────────────────────────────────────────────────────
// WeChat parser (TXT + CSV)
// ────────────────────────────────────────────────────────────────────────────

function parseCsvRow(line) {
  const out = [];
  let cur = "";
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (inQ && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQ = !inQ;
      }
    } else if (c === "," && !inQ) {
      out.push(cur);
      cur = "";
    } else {
      cur += c;
    }
  }
  out.push(cur);
  return out;
}

function parseWechatCsv(rawText) {
  const lines = rawText.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return [];

  const header = parseCsvRow(lines[0]).map((h) => h.trim().toLowerCase());
  const findIdx = (names) => {
    for (const n of names) {
      const i = header.findIndex((h) => h === n || h.includes(n));
      if (i >= 0) return i;
    }
    return -1;
  };

  const timeIdx = findIdx(["时间", "time", "timestamp", "date", "datetime"]);
  const speakerIdx = findIdx(["发送者", "speaker", "sender", "昵称", "name", "from", "user", "author"]);
  const msgIdx = findIdx(["内容", "message", "text", "content", "body"]);

  const turns = [];
  for (let i = 1; i < lines.length; i++) {
    const f = parseCsvRow(lines[i]);
    if (f.length < 2) continue;
    const speaker = speakerIdx >= 0 ? String(f[speakerIdx] || "").trim() : "unknown";
    const text = msgIdx >= 0 ? String(f[msgIdx] || "").trim() : String(f[f.length - 1] || "").trim();
    const tsStr = timeIdx >= 0 ? String(f[timeIdx] || "").trim() : "";
    if (!text) continue;

    turns.push({
      role: classifySpeaker(speaker),
      speaker: speaker || "unknown",
      text,
      ts: normalizeTs(tsStr),
    });
  }

  return turns;
}

function parseWechatTxt(rawText) {
  const lines = rawText.split(/\r?\n/);
  const turns = [];

  // timestamp-first: "2026-12-22 10:30:15 昵称"
  const HEADER_TS_FIRST = /^(\d{4}[-/]\d{1,2}[-/]\d{1,2})\s+(\d{1,2}:\d{2}(?::\d{2})?)\s+(.+?)\s*$/;
  // speaker-first: "昵称 2026/12/22 10:30"
  const HEADER_SPK_FIRST = /^(.+?)\s+(\d{4}[-/]\d{1,2}[-/]\d{1,2})\s+(\d{1,2}:\d{2}(?::\d{2})?)\s*$/;

  let current = null;
  const flush = () => {
    if (current && current.text.trim()) {
      turns.push({
        role: classifySpeaker(current.speaker),
        speaker: current.speaker,
        text: current.text.trim(),
        ts: current.ts,
      });
    }
    current = null;
  };

  for (const line of lines) {
    const m1 = line.match(HEADER_TS_FIRST);
    const m2 = !m1 && line.match(HEADER_SPK_FIRST);

    if (m1) {
      flush();
      current = {
        speaker: m1[3].trim(),
        ts: normalizeTs(`${m1[1]} ${m1[2]}`),
        text: "",
      };
    } else if (m2) {
      flush();
      current = {
        speaker: m2[1].trim(),
        ts: normalizeTs(`${m2[2]} ${m2[3]}`),
        text: "",
      };
    } else if (current) {
      current.text += (current.text ? "\n" : "") + line;
    }
  }
  flush();

  return turns;
}

function parseWechat(rawText, filePath) {
  const ext = (filePath || "").toLowerCase().split(".").pop();
  const firstLine = rawText.split(/\r?\n/)[0] || "";
  const looksCsv =
    ext === "csv" ||
    (firstLine.includes(",") && !/^\d{4}[-/]/.test(firstLine) && !/:/.test(firstLine.split(",")[0]));

  return looksCsv ? parseWechatCsv(rawText) : parseWechatTxt(rawText);
}

// ────────────────────────────────────────────────────────────────────────────
// JSONL parser
// ────────────────────────────────────────────────────────────────────────────

function parseJsonl(rawText) {
  const lines = rawText.split(/\r?\n/).filter((l) => l.trim());
  const turns = [];

  for (const line of lines) {
    const rawObj = safeJsonParse(line);
    if (!rawObj || typeof rawObj !== "object") continue;
    const obj = (rawObj.item && typeof rawObj.item === "object") ? rawObj.item : rawObj;

    // Skip raw tool dumps / receipts / function calls
    if (
      obj.tool ||
      obj.tool_name ||
      obj.tool_call ||
      obj.type === "tool" ||
      obj.type === "tool_result" ||
      obj.type === "function_call" ||
      obj.type === "function_call_output" ||
      obj.type === "reasoning"
    ) {
      continue;
    }
    if (obj.receipt && !obj.role && !obj.sender && !obj.content) continue;

    // Determine role
    let rawRole = obj.role ?? obj.sender ?? obj.from ?? obj.author ?? obj.type;
    if (rawRole && typeof rawRole === "object") {
      rawRole = rawRole.role ?? rawRole.name ?? "";
    }
    const roleStr = String(rawRole || "").toLowerCase();
    if (roleStr === "system" || roleStr === "tool" || roleStr === "function" || roleStr === "developer") {
      continue;
    }

    // Text extraction
    let text = obj.content ?? obj.text ?? obj.message ?? "";
    if (text == null) text = "";
    if (typeof text !== "string") {
      text = extractText(text);
    }
    if (!text || !text.trim()) continue;

    let normRole;
    if (roleStr === "user" || roleStr === "human") normRole = "user";
    else if (roleStr === "assistant" || roleStr === "ai" || roleStr === "model" || roleStr === "bot")
      normRole = "assistant";
    else normRole = "other";

    let speaker = obj.sender ?? obj.author ?? obj.role ?? obj.from ?? normRole;
    if (speaker && typeof speaker === "object") {
      speaker = speaker.name ?? speaker.role ?? normRole;
    }

    turns.push({
      role: normRole,
      speaker: String(speaker || normRole),
      text: text.trim(),
      ts: normalizeTs(obj.ts ?? obj.timestamp ?? obj.created_at ?? obj.time ?? obj.date),
    });
  }

  return turns;
}

// ────────────────────────────────────────────────────────────────────────────
// Plain text / Markdown parser
// ────────────────────────────────────────────────────────────────────────────

const SPEAKER_PREFIX_RE =
  /^(?:\*\*|__)?(用户|我|你|user|human|ai|assistant|chatgpt|claude|bot|助手|机器人|q|a|问|答)(?:\*\*|__)?\s*[:：]\s*(.*)$/i;

function parseText(rawText) {
  const lines = rawText.split(/\r?\n/);
  const turns = [];

  let current = null;
  const flush = () => {
    if (current && current.text.trim()) {
      turns.push({
        role: classifySpeaker(current.speaker),
        speaker: current.speaker,
        text: current.text.trim(),
        ts: null,
      });
    }
    current = null;
  };

  for (const line of lines) {
    const m = line.match(SPEAKER_PREFIX_RE);
    if (m) {
      flush();
      current = { speaker: m[1], text: m[2] || "" };
    } else if (current) {
      current.text += (current.text ? "\n" : "") + line;
    } else if (line.trim()) {
      // Paragraph without prefix
      current = { speaker: "unknown", text: line };
    }
  }
  flush();

  // No speaker prefixes detected → split by blank lines
  if (turns.every((t) => t.speaker === "unknown")) {
    const paragraphs = rawText.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
    if (paragraphs.length > 1) {
      return paragraphs.map((p) => ({
        role: "other",
        speaker: "unknown",
        text: p,
        ts: null,
      }));
    }
  }

  return turns;
}

// ────────────────────────────────────────────────────────────────────────────
// parseChatLog dispatcher
// ────────────────────────────────────────────────────────────────────────────

export function parseChatLog(rawText, { format = "auto", filePath = "" } = {}) {
  const text = String(rawText ?? "");
  const fmt = format === "auto" ? detectFormat(filePath, text) : format;

  try {
    switch (fmt) {
      case "chatgpt": {
        const parsed = safeJsonParse(text);
        return parsed ? parseChatGpt(parsed) : [];
      }
      case "claude": {
        const parsed = safeJsonParse(text);
        return parsed ? parseClaude(parsed) : [];
      }
      case "jsonl":
        return parseJsonl(text);
      case "wechat":
        return parseWechat(text, filePath);
      case "text":
      default:
        return parseText(text);
    }
  } catch {
    return [];
  }
}

// ────────────────────────────────────────────────────────────────────────────
// chunkTurns
// ────────────────────────────────────────────────────────────────────────────

export function chunkTurns(turns, { maxChars = 4500, maxChunks = 30 } = {}) {
  const chunks = [];
  let current = [];
  let currentChars = 0;

  const flush = () => {
    if (current.length === 0) return;
    const text = current.map(renderTurn).join("\n");
    chunks.push({
      index: chunks.length,
      chars: text.length,
      text,
      turnCount: current.length,
    });
    current = [];
    currentChars = 0;
  };

  for (const t of turns) {
    const rendered = renderTurn(t);
    const len = rendered.length + 1;

    if (currentChars + len > maxChars && current.length > 0) {
      flush();
    }
    if (chunks.length >= maxChunks) {
      current = [];
      break;
    }

    current.push(t);
    currentChars += len;
  }

  if (current.length > 0 && chunks.length < maxChunks) flush();

  return chunks;
}

// ────────────────────────────────────────────────────────────────────────────
// heuristicExtract
// ────────────────────────────────────────────────────────────────────────────

const HEURISTIC_TRIGGERS = [
  { re: /(我叫|我的?名字|我姓|叫我|我是做|我从事|call me|my name is|i'?m called|i'?m a\s+\w+)/i, chapter: "01-people", tags: ["identity"] },
  { re: /(我住在|我来自|我搬去|我在.{1,12}生活|i live in|i'?m from|i live at|i'?m based in|i moved to)/i, chapter: "01-people", tags: ["location"] },
  { re: /(i work at|i work for|我在.{1,20}(?:工作|上班)|我换了工作)/i, chapter: "01-people", tags: ["work"] },
  { re: /(我养了|我家的?(?:猫|狗|宠物)|i have a (?:cat|dog|pet)|my (?:cat|dog|pet))/i, chapter: "01-people", tags: ["pet"] },
  { re: /(我戒了|我戒掉|我改喝|我改吃|我改用|我换成|我现在只|i quit|i switched to|i only drink|i only use|i'?m allergic to|i can'?t eat)/i, chapter: "02-prefs", tags: ["preference", "update"] },
  { re: /(我喜欢|我最爱|我爱|我偏好|我比较喜欢|我享受|我挺喜欢|my favorite|i like|i love|i enjoy|i prefer|i'?m into|i'?m fond of)/i, chapter: "02-prefs", tags: ["preference"] },
  { re: /(我不喜欢|我讨厌|我厌恶|我恨|我最烦|我受不了|我不吃|我不喝|i hate|i dislike|i don'?t like|i can'?t stand|i detest)/i, chapter: "02-prefs", tags: ["dislike"] },
  { re: /(我习惯|我平时|我通常|我经常|我总是|我从不|我一般|我不怎么|i usually|i always|i often|i never|i tend to|i typically)/i, chapter: "02-prefs", tags: ["habit"] },
  { re: /(记住|请记住|要记得|帮我记|remember that|please remember|don'?t forget)/i, chapter: "02-prefs", tags: ["note"] },
];

const TRIGGER_PREFIXES = [
  "我喜欢", "我最爱", "我爱", "我讨厌", "我不喜欢", "我偏好", "我比较喜欢", "我享受", "我挺喜欢", "我最烦", "我受不了",
  "我戒了", "我戒掉", "我改喝", "我改吃", "我改用", "我换成", "我现在只", "我不吃", "我不喝",
  "我习惯", "我平时", "我通常", "我经常", "我总是", "我从不", "我一般", "我不怎么",
  "我叫", "叫我", "我的名字是", "我的名字", "我姓", "我住在", "我来自", "我搬去", "我养了", "记住", "请记住", "要记得", "帮我记",
  "i like", "i love", "i enjoy", "i prefer", "i hate", "i dislike", "i don't like", "my favorite",
  "i quit", "i switched to", "i only drink", "i only use", "i'm allergic to", "i can't eat",
  "i usually", "i always", "i often", "i never", "i tend to", "i typically",
  "my name is", "call me", "i'm called", "i live in", "i'm from", "i'm based in", "i moved to",
  "remember that", "please remember", "don't forget", "i work at", "i work for",
];

function deriveTitle(fact) {
  const lower = fact.toLowerCase();
  for (const p of TRIGGER_PREFIXES) {
    const idx = lower.indexOf(p.toLowerCase());
    if (idx >= 0) {
      const after = fact
        .slice(idx + p.length)
        .trim()
        .replace(/^[,，。.\s]+/, "");
      if (after) return after.slice(0, 40);
    }
  }
  return fact.slice(0, 40);
}

export function heuristicExtract(turns) {
  const entries = [];
  const seen = new Set();
  const traitHints = {};

  const sentenceSplit = /[。.!?！？\n]+/;

  for (const turn of turns) {
    if (!turn || turn.role !== "user") continue;
    const text = String(turn.text || "");
    if (!text.trim()) continue;

    const sentences = text.split(sentenceSplit).map((s) => s.trim()).filter(Boolean);

    for (const sentence of sentences) {
      for (const trig of HEURISTIC_TRIGGERS) {
        if (!trig.re.test(sentence)) continue;

        const fact = sentence.length > 60 ? sentence.slice(0, 60) : sentence;
        const key = fact.toLowerCase().replace(/\s+/g, " ").trim();
        if (!key || seen.has(key)) break;
        seen.add(key);

        entries.push({
          chapter: trig.chapter,
          title: deriveTitle(fact),
          fact,
          tags: trig.tags.slice(),
          replaces: "",
        });
        break; // one trigger per sentence
      }
    }
  }

  return { entries, traitHints };
}

// ────────────────────────────────────────────────────────────────────────────
// LLM credential resolution (coherent provider/key/base/model selection)
// ────────────────────────────────────────────────────────────────────────────

export function resolveLlmCreds({ apiBase, apiKey, model, env = process.env } = {}) {
  const clean = (v) => (typeof v === "string" ? v.trim() : "");
  const explicitKey = clean(apiKey);
  const explicitBase = clean(apiBase);
  const explicitModel = clean(model);

  if (explicitKey) {
    return {
      provider: "custom",
      apiKey: explicitKey,
      apiBase: explicitBase || clean(env.SOULBOOK_LLM_BASE) || "https://api.openai.com/v1",
      model: explicitModel || clean(env.SOULBOOK_LLM_MODEL) || "gpt-4o-mini",
    };
  }

  if (clean(env.SOULBOOK_LLM_KEY)) {
    return {
      provider: "soulbook",
      apiKey: clean(env.SOULBOOK_LLM_KEY),
      apiBase: explicitBase || clean(env.SOULBOOK_LLM_BASE) || "https://api.openai.com/v1",
      model: explicitModel || clean(env.SOULBOOK_LLM_MODEL) || "gpt-4o-mini",
    };
  }

  if (clean(env.DEEPSEEK_API_KEY)) {
    return {
      provider: "deepseek",
      apiKey: clean(env.DEEPSEEK_API_KEY),
      apiBase: explicitBase || clean(env.DEEPSEEK_API_BASE) || "https://api.deepseek.com/v1",
      model: explicitModel || clean(env.DEEPSEEK_MODEL) || "deepseek-chat",
    };
  }

  if (clean(env.OPENAI_API_KEY)) {
    return {
      provider: "openai",
      apiKey: clean(env.OPENAI_API_KEY),
      apiBase: explicitBase || clean(env.OPENAI_API_BASE) || "https://api.openai.com/v1",
      model: explicitModel || clean(env.OPENAI_MODEL) || "gpt-4o-mini",
    };
  }

  return {
    provider: "none",
    apiKey: "",
    apiBase: explicitBase || clean(env.SOULBOOK_LLM_BASE) || "https://api.openai.com/v1",
    model: explicitModel || clean(env.SOULBOOK_LLM_MODEL) || "gpt-4o-mini",
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Prompt builders
// ────────────────────────────────────────────────────────────────────────────

const DEFAULT_PROMPT_TRAITS = ["concise", "proactive", "warmth", "directness", "humor", "rigor"];

export function buildAiPrompt(chunkText, allowedTraits = DEFAULT_PROMPT_TRAITS) {
  const traitKeys = Array.isArray(allowedTraits) && allowedTraits.length ? allowedTraits : DEFAULT_PROMPT_TRAITS;
  const exampleTraits = Object.fromEntries(traitKeys.slice(0, 2).map((k) => [k, 0]));
  const systemPrompt = [
    "You distill chat logs into durable memory entries for SoulBook v2.",
    "Read the conversation chunk and extract stable facts about the USER only.",
    "",
    "Return ONLY valid JSON with this exact shape:",
    `{"entries":[{"chapter":"01-people|02-prefs|03-memes|04-knowledge","title":"...","fact":"<=60 chars concise fact","tags":["..."],"replaces":""}],"traitHints":${JSON.stringify(exampleTraits)}}`,
    "",
    "Chapters: 01-people (identity, relationships, location, work), 02-prefs (preferences, habits, likes, dislikes), 03-memes (in-jokes, recurring phrases), 04-knowledge (skills, projects, domain knowledge).",
    `Allowed traitHints keys for the current preset: ${traitKeys.join(", ")}. Integers in [-4, 4]; omit any unsure trait.`,
    "Do NOT extract assistant chatter or transient content. Skip anything that is not about the user.",
    "Return ONLY the JSON object — no prose, no markdown fences.",
  ].join("\n");

  const userPrompt = [
    "=== CONVERSATION CHUNK ===",
    String(chunkText ?? ""),
    "=== END CHUNK ===",
  ].join("\n");

  return [
    { role: "system", content: systemPrompt },
    { role: "user", content: userPrompt },
  ];
}

function buildPlanPromptTemplate(allowedTraits = DEFAULT_PROMPT_TRAITS) {
  const traitKeys = Array.isArray(allowedTraits) && allowedTraits.length ? allowedTraits : DEFAULT_PROMPT_TRAITS;
  const exampleTraits = Object.fromEntries(traitKeys.slice(0, 2).map((k) => [k, 0]));
  return [
    "# SoulBook v2 — Chat Log Distillation Prompt",
    "",
    "You are a precise chat log distiller. Read the conversation chunk below and extract durable facts about the USER.",
    "",
    "Return ONLY valid JSON with this exact shape:",
    "",
    "{",
    '  "entries": [',
    "    {",
    '      "chapter": "01-people" | "02-prefs" | "03-memes" | "04-knowledge",',
    '      "title": "short title",',
    '      "fact": "<=60 chars concise fact",',
    '      "tags": ["tag1", "tag2"],',
    '      "replaces": ""',
    "    }",
    "  ],",
    `  "traitHints": ${JSON.stringify(exampleTraits)}`,
    "}",
    "",
    "## Rules",
    "- 01-people: identity, relationships, location, work",
    "- 02-prefs: preferences, habits, likes, dislikes",
    "- 03-memes: in-jokes, recurring phrases, callbacks",
    "- 04-knowledge: skills, projects, domain knowledge",
    `- traitHints: allowed keys for current preset are [${traitKeys.join(", ")}], integers in [-4, 4], omit if unsure`,
    "- Extract only durable facts about the user",
    "- Skip assistant content and transient chatter",
    "- No prose, no code fences — JSON only",
    "",
    "## Piping back",
    "After generating JSON, feed it into SoulBook:",
    "",
    "    soulbook ingest --stdin < distilled.json",
    "",
    "## Conversation chunk",
    "{{CHUNK}}",
  ].join("\n");
}

// ────────────────────────────────────────────────────────────────────────────
// AI distillation
// ────────────────────────────────────────────────────────────────────────────

export function parseAiResponse(content) {
  let str = String(content ?? "").trim();
  if (!str) {
    return { ok: false, error: "empty assistant content", entries: [], traitHints: {} };
  }
  const start = str.indexOf("{");
  const end = str.lastIndexOf("}");
  if (start < 0 || end <= start) {
    return { ok: false, error: "response does not contain a JSON object", entries: [], traitHints: {} };
  }
  str = str.slice(start, end + 1);
  const parsed = safeJsonParse(str);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "invalid JSON object in assistant content", entries: [], traitHints: {} };
  }
  if (parsed.entries !== undefined && !Array.isArray(parsed.entries)) {
    return { ok: false, error: "field 'entries' must be an array", entries: [], traitHints: {} };
  }
  const rawEntries = Array.isArray(parsed.entries) ? parsed.entries : [];
  const entries = [];
  for (const item of rawEntries) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const fact = String(item.fact ?? "").trim().slice(0, 120);
    if (!fact) continue;
    const chapter = String(item.chapter ?? "02-prefs").trim() || "02-prefs";
    const title = String(item.title ?? "").trim().slice(0, 40) || deriveTitle(fact);
    const tags = Array.isArray(item.tags) ? item.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 8) : [];
    const replaces = String(item.replaces ?? "").trim().slice(0, 60);
    entries.push({ chapter, title, fact, tags, replaces });
  }
  const traitHints = {};
  if (parsed.traitHints && typeof parsed.traitHints === "object" && !Array.isArray(parsed.traitHints)) {
    for (const [k, v] of Object.entries(parsed.traitHints)) {
      const key = String(k || "").trim();
      const n = Math.trunc(Number(v));
      if (key && Number.isFinite(n) && n !== 0) traitHints[key] = Math.max(-4, Math.min(4, n));
    }
  }
  return { ok: true, entries, traitHints };
}

export async function aiDistillChunks(chunks, llmOpts = {}) {
  const creds = resolveLlmCreds(llmOpts);
  if (!creds.apiKey) {
    throw new Error("No LLM API key configured (set SOULBOOK_LLM_KEY, DEEPSEEK_API_KEY, or OPENAI_API_KEY)");
  }
  const url = creds.apiBase.replace(/\/+$/, "") + "/chat/completions";
  const allEntries = [];
  const mergedHints = {};
  const chunkErrors = [];
  let succeededChunks = 0;
  let failedChunks = 0;
  let emptyChunks = 0;

  for (let idx = 0; idx < chunks.length; idx++) {
    const chunk = chunks[idx];
    try {
      const messages = buildAiPrompt(chunk.text, llmOpts.allowedTraits);
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${creds.apiKey}`,
        },
        body: JSON.stringify({
          model: creds.model,
          messages,
          temperature: 0.1,
        }),
        signal: AbortSignal.timeout(Number(llmOpts.timeoutMs) || 60000),
      });
      if (!res.ok) {
        let detail = "";
        try {
          detail = (await res.text()).slice(0, 200);
        } catch {}
        failedChunks += 1;
        chunkErrors.push({
          chunkIndex: idx + 1,
          status: res.status,
          reason: `HTTP ${res.status}${detail ? `: ${detail}` : ""}`,
        });
        continue;
      }
      let data;
      try {
        data = await res.json();
      } catch (jsonErr) {
        failedChunks += 1;
        chunkErrors.push({
          chunkIndex: idx + 1,
          status: res.status,
          reason: `Invalid provider JSON: ${jsonErr?.message || jsonErr}`,
        });
        continue;
      }
      const content = data?.choices?.[0]?.message?.content;
      if (typeof content !== "string" || !content.trim()) {
        failedChunks += 1;
        chunkErrors.push({
          chunkIndex: idx + 1,
          status: res.status,
          reason: "Malformed provider response: missing choices[0].message.content",
        });
        continue;
      }
      const out = parseAiResponse(content);
      if (!out.ok) {
        failedChunks += 1;
        chunkErrors.push({
          chunkIndex: idx + 1,
          status: res.status,
          reason: `Malformed distillation payload: ${out.error}`,
        });
        continue;
      }
      succeededChunks += 1;
      if (out.entries.length === 0 && Object.keys(out.traitHints).length === 0) {
        emptyChunks += 1;
      }
      allEntries.push(...out.entries);
      for (const [k, v] of Object.entries(out.traitHints)) {
        mergedHints[k] = Math.max(-8, Math.min(8, (mergedHints[k] || 0) + v));
      }
    } catch (err) {
      failedChunks += 1;
      chunkErrors.push({
        chunkIndex: idx + 1,
        status: 0,
        reason: String(err?.message || err),
      });
    }
  }
  return {
    entries: allEntries,
    traitHints: mergedHints,
    succeededChunks,
    failedChunks,
    emptyChunks,
    chunkErrors,
    model: creds.model,
    provider: creds.provider,
  };
}

function collectFiles(inputPath, maxFiles = 20) {
  const stat = fs.statSync(inputPath);
  if (stat.isFile()) return [inputPath];
  const exts = new Set([".json", ".jsonl", ".txt", ".md", ".csv"]);
  const found = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (found.length >= maxFiles) return;
      if (ent.name.startsWith(".")) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (exts.has(path.extname(ent.name).toLowerCase())) found.push(full);
    }
  };
  walk(inputPath);
  return found;
}

export async function importSource(db, inputPath, options = {}) {
  const {
    format = "auto",
    mode = "auto",
    maxChunks = 20,
    maxChars = 4500,
    dryRun = false,
    apiBase,
    apiKey,
    model,
    allowCustomTraits = false,
    timeoutMs,
  } = options || {};

  if (!inputPath || !fs.existsSync(inputPath)) {
    return { ok: false, error: `Input path not found: ${inputPath}` };
  }

  const files = collectFiles(inputPath, 20);
  if (!files.length) return { ok: false, error: "No supported chat files found" };

  const allTurns = [];
  const detectedFormats = new Set();
  for (const file of files) {
    let raw = "";
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const fmt = format === "auto" ? detectFormat(file, raw) : format;
    detectedFormats.add(fmt);
    const turns = parseChatLog(raw, { format: fmt, filePath: file });
    allTurns.push(...turns);
  }

  const chunks = chunkTurns(allTurns, { maxChars, maxChunks });
  const chunkedTurns = chunks.reduce((sum, c) => sum + (c.turnCount || 0), 0);
  const truncatedTurns = Math.max(0, allTurns.length - chunkedTurns);
  const truncated = truncatedTurns > 0;
  const creds = resolveLlmCreds({ apiBase, apiKey, model });
  const chosenMode = mode === "auto" ? (creds.apiKey ? "ai" : "heuristic") : mode;
  const allowedTraits = db && typeof db.view === "function"
    ? Object.keys(db.view("traits") || {})
    : DEFAULT_PROMPT_TRAITS;

  const truncationWarning = truncated
    ? `Input reached --max-chunks=${maxChunks}: ${chunkedTurns}/${allTurns.length} turns included (${truncatedTurns} older/remaining turns skipped). Re-run with a larger --max-chunks to process more.`
    : undefined;

  if (chosenMode === "plan") {
    return {
      ok: true,
      mode: "plan",
      files: files.length,
      formats: Array.from(detectedFormats),
      totalTurns: allTurns.length,
      processedTurns: chunkedTurns,
      truncated,
      truncatedTurns,
      warning: truncationWarning,
      chunks: chunks.map((c, idx) => ({
        index: idx + 1,
        chars: c.text.length,
        turns: c.turnCount,
        preview: c.text.slice(0, 120).replace(/\s+/g, " "),
        text: c.text,
      })),
      promptTemplate: buildPlanPromptTemplate(allowedTraits),
    };
  }

  let extracted = [];
  let traitHints = {};
  let failedChunks = 0;
  let succeededChunks = 0;
  let emptyChunks = 0;
  let chunkErrors = [];

  if (chosenMode === "ai") {
    const res = await aiDistillChunks(chunks, { apiBase, apiKey, model, allowedTraits, timeoutMs });
    extracted = res.entries;
    traitHints = res.traitHints;
    failedChunks = res.failedChunks;
    succeededChunks = res.succeededChunks;
    emptyChunks = res.emptyChunks;
    chunkErrors = res.chunkErrors;

    if (chunks.length > 0 && failedChunks === chunks.length) {
      return {
        ok: false,
        mode: chosenMode,
        dryRun: !!dryRun,
        files: files.length,
        formats: Array.from(detectedFormats),
        totalTurns: allTurns.length,
        processedTurns: chunkedTurns,
        truncated,
        truncatedTurns,
        chunks: chunks.length,
        succeededChunks: 0,
        failedChunks,
        chunkErrors,
        extractedCount: 0,
        error: `AI distillation failed for all ${failedChunks}/${chunks.length} chunk(s): ${chunkErrors[0]?.reason || "unknown error"}`,
      };
    }
  } else {
    const h = heuristicExtract(allTurns);
    extracted = Array.isArray(h) ? h : (Array.isArray(h?.entries) ? h.entries : []);
    if (h?.traitHints && typeof h.traitHints === "object") traitHints = h.traitHints;
  }

  let ingestStats = { inserted: 0, deduped: 0, replaced: 0, skipped: 0 };
  if (!dryRun && db && extracted.length) {
    ingestStats = db.ingestBatch(extracted, { source: `import:${Array.from(detectedFormats).join("+")}` });
  }
  let tuneResult = null;
  if (!dryRun && db && Object.keys(traitHints).length) {
    tuneResult = db.tune({
      changes: traitHints,
      reason: "聊天记录导入演化",
      allowCustom: Boolean(allowCustomTraits),
    });
  }

  const partialFailure = chosenMode === "ai" && failedChunks > 0 && succeededChunks > 0;
  const warnings = [];
  if (chosenMode !== "heuristic" && truncationWarning) warnings.push(truncationWarning);
  if (partialFailure) {
    warnings.push(`AI distillation partially failed: ${failedChunks}/${chunks.length} chunk(s) failed (${succeededChunks} succeeded).`);
  }
  if (chosenMode === "ai" && failedChunks === 0 && extracted.length === 0 && emptyChunks > 0) {
    warnings.push(`AI provider returned valid JSON with 0 extractable facts across ${emptyChunks} chunk(s).`);
  }

  return {
    ok: true,
    mode: chosenMode,
    dryRun: !!dryRun,
    partialFailure,
    files: files.length,
    formats: Array.from(detectedFormats),
    totalTurns: allTurns.length,
    processedTurns: chosenMode === "heuristic" ? allTurns.length : chunkedTurns,
    truncated: chosenMode === "heuristic" ? false : truncated,
    truncatedTurns: chosenMode === "heuristic" ? 0 : truncatedTurns,
    warning: warnings.length ? warnings.join(" ") : undefined,
    chunks: chunks.length,
    succeededChunks,
    failedChunks,
    emptyChunks,
    chunkErrors,
    extractedCount: extracted.length,
    preview: extracted.slice(0, 8),
    ingest: ingestStats,
    tune: tuneResult,
    hint: chosenMode === "heuristic" && !creds.apiKey
      ? "当前为免Key规则提取（仅抓明确表达句式）；建议设置 DEEPSEEK_API_KEY/SOULBOOK_LLM_KEY 用 --mode ai，或用 --mode plan 交给当前 AI 蒸馏后管道回灌。"
      : undefined,
  };
}

