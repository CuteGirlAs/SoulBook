#!/usr/bin/env node
/**
 * SoulBook Auto-Recall & Capture-Hint Hook (zero-dependency, <15ms)
 * - Casual greetings/banter: outputs NOTHING (0 tokens, <1ms, zero SQL).
 * - Relevant prompts: automatically runs FTS5 + concept-bridge (and hybrid
 *   vectors when OLLAMA_EMBED_MODEL / SOULBOOK_EMBED_URL / --hybrid is set).
 * - Durable user preference/fact statements: appends a tiny capture reminder so
 *   the AI persists updates cleanly (closing the read+write loop with 0 LLM cost).
 *
 * Formats:
 *   --format text         Plain text stdout (Claude Code UserPromptSubmit, default)
 *   --format antigravity  Strict protojson for Antigravity PreInvocation
 *                         (debounces on invocationNum > 0 and reads lastUserInput)
 */
import path from "node:path";
import os from "node:os";
import { SoulBookDB } from "../src/db.mjs";

const CAPTURE_CUE_RE =
  /(记住|请记住|帮我记|记一下|我以后|我戒了|我戒掉|我换成|我改喝|我改吃|我改用|我不喝|我不吃|我讨厌|我最爱|我偏好|我习惯|我叫|叫我|我搬去|我住在|我换了工作|remember that|please remember|don'?t forget|i quit|i switched to|i only drink|i prefer|i hate|i dislike|call me|my name is|i moved to|i live in|i work at)/i;

function parseArgs(argv) {
  let dir = process.env.SOULBOOK_DIR || path.join(os.homedir(), ".soulbook");
  let topK = 3;
  let format = "text";
  let hybrid = false;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--dir" && argv[i + 1]) { dir = argv[++i]; continue; }
    if (argv[i].startsWith("--dir=")) { dir = argv[i].slice(6); continue; }
    if (argv[i] === "--top" && argv[i + 1]) { topK = Number(argv[++i]) || 3; continue; }
    if (argv[i] === "--format" && argv[i + 1]) { format = argv[++i].toLowerCase(); continue; }
    if (argv[i].startsWith("--format=")) { format = argv[i].slice(9).toLowerCase(); continue; }
    if (argv[i] === "--hybrid") { hybrid = true; continue; }
    rest.push(argv[i]);
  }
  return { dir, topK, format, hybrid, argQuery: rest.join(" ").trim() };
}

async function readStdinIfPiped() {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  for await (const c of process.stdin) chunks.push(typeof c === "string" ? Buffer.from(c) : c);
  return Buffer.concat(chunks).toString("utf8").trim();
}

function parseStdinPayload(raw) {
  if (!raw) return { query: "", invocationNum: 0 };
  try {
    const obj = JSON.parse(raw);
    const query = String(
      obj?.lastUserInput ?? obj?.prompt ?? obj?.user_prompt ?? obj?.message ?? obj?.text ?? ""
    ).trim();
    const invocationNum = Number.isFinite(Number(obj?.invocationNum)) ? Number(obj.invocationNum) : 0;
    return { query, invocationNum };
  } catch {
    return { query: raw, invocationNum: 0 };
  }
}

function emitResult(format, text) {
  if (format === "antigravity") {
    const payload = text
      ? { injectSteps: [{ systemMessage: { systemMessage: text } }] }
      : {};
    process.stdout.write(JSON.stringify(payload) + "\n");
  } else if (text) {
    process.stdout.write(text + "\n");
  }
}

const { dir, topK, format, hybrid, argQuery } = parseArgs(process.argv.slice(2));

try {
  const stdinRaw = argQuery ? "" : await readStdinIfPiped();
  const parsed = argQuery ? { query: argQuery, invocationNum: 0 } : parseStdinPayload(stdinRaw);

  // In Antigravity PreInvocation, only fire once per user turn (invocationNum === 0)
  if (format === "antigravity" && parsed.invocationNum > 0) {
    emitResult(format, "");
    process.exit(0);
  }

  const query = parsed.query;
  if (!query) {
    emitResult(format, "");
    process.exit(0);
  }

  const db = new SoulBookDB(dir);
  const useHybrid = Boolean(hybrid || process.env.SOULBOOK_EMBED_URL || process.env.OLLAMA_EMBED_MODEL);
  const res = useHybrid
    ? await db.routeHybrid(query, { topK })
    : db.route(query, { topK });
  db.close();

  const sections = [];
  if (res.hit && res.items.length > 0) {
    const modeTag = res.hybrid ? " · hybrid" : "";
    const lines = res.items.map(
      (it) => `- [${it.chapter}] ${it.title ? `${it.title}: ` : ""}${it.fact}`
    );
    sections.push(`[SoulBook Auto-Recall · ${res.ms.toFixed(1)}ms${modeTag}]\n${lines.join("\n")}`);
  }

  if (res.reason !== "casual" && query.length >= 4 && CAPTURE_CUE_RE.test(query)) {
    sections.push(
      `[SoulBook Capture Hint] User stated a durable fact/preference—save it via soulbook write / soulbook_write (set replaces if updating an older entry).`
    );
  }

  emitResult(format, sections.join("\n"));
} catch {
  // Never block user prompts on hook error
  emitResult(format, "");
  process.exit(0);
}
