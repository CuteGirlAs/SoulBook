#!/usr/bin/env node
/**
 * SoulBook UserPromptSubmit Auto-Recall Hook (zero-dependency, <15ms)
 * - Casual greetings/banter: outputs NOTHING (0 tokens, <1ms, zero SQL).
 * - Relevant user prompts: injects top matching memories automatically so the AI
 *   never forgets to consult SoulBook.
 *
 * Accepts stdin JSON ({ prompt | user_prompt | message | text }) or plain text,
 * or CLI arg: node prompt-recall.mjs --dir ~/.soulbook "query"
 */
import path from "node:path";
import os from "node:os";
import { SoulBookDB } from "../src/db.mjs";

function parseArgs(argv) {
  let dir = process.env.SOULBOOK_DIR || path.join(os.homedir(), ".soulbook");
  let topK = 3;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--dir" && argv[i + 1]) { dir = argv[++i]; continue; }
    if (argv[i].startsWith("--dir=")) { dir = argv[i].slice(6); continue; }
    if (argv[i] === "--top" && argv[i + 1]) { topK = Number(argv[++i]) || 3; continue; }
    rest.push(argv[i]);
  }
  return { dir, topK, argQuery: rest.join(" ").trim() };
}

async function readStdinIfPiped() {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  for await (const c of process.stdin) chunks.push(typeof c === "string" ? Buffer.from(c) : c);
  return Buffer.concat(chunks).toString("utf8").trim();
}

function extractPrompt(raw) {
  if (!raw) return "";
  try {
    const obj = JSON.parse(raw);
    return String(obj?.prompt ?? obj?.user_prompt ?? obj?.message ?? obj?.text ?? "").trim();
  } catch {
    return raw;
  }
}

try {
  const { dir, topK, argQuery } = parseArgs(process.argv.slice(2));
  const query = argQuery || extractPrompt(await readStdinIfPiped());
  if (!query) process.exit(0);

  const db = new SoulBookDB(dir);
  const res = db.route(query, { topK });
  db.close();

  if (res.hit && res.items.length > 0) {
    const lines = res.items.map(
      (it) => `- [${it.chapter}] ${it.title ? `${it.title}: ` : ""}${it.fact}`
    );
    process.stdout.write(`[SoulBook Auto-Recall · ${res.ms.toFixed(1)}ms]\n${lines.join("\n")}\n`);
  }
} catch {
  // Never block user prompts on hook error
  process.exit(0);
}
