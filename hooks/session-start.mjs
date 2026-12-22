#!/usr/bin/env node
/**
 * SoulBook SessionStart Hook (zero-dependency, <25ms)
 * Injects the cache-frozen L0 prefix once at session start so the AI always
 * knows your active persona & memory chapters without manual prompting.
 *
 * Formats:
 *   --format text         Plain text stdout (Claude Code / generic CLI hooks, default)
 *   --format antigravity  Strict protojson { injectSteps: [{ systemMessage: { systemMessage } }] }
 */
import path from "node:path";
import os from "node:os";
import { SoulBookDB } from "../src/db.mjs";

function parseArgs(argv) {
  let dir = process.env.SOULBOOK_DIR || path.join(os.homedir(), ".soulbook");
  let format = "text";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--dir" && argv[i + 1]) { dir = argv[++i]; continue; }
    if (argv[i].startsWith("--dir=")) { dir = argv[i].slice(6); continue; }
    if (argv[i] === "--format" && argv[i + 1]) { format = argv[++i].toLowerCase(); continue; }
    if (argv[i].startsWith("--format=")) { format = argv[i].slice(9).toLowerCase(); continue; }
  }
  return { dir, format };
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

const { dir, format } = parseArgs(process.argv.slice(2));
try {
  const db = new SoulBookDB(dir);
  const prefix = db.getFrozenPrefix();
  const stats = db.stats();
  db.close();
  if (prefix) {
    const msg = `[SoulBook Session Prefix · ${stats.entries.active} active memories · preset=${stats.preset}]\n${prefix}`;
    emitResult(format, msg);
  } else {
    emitResult(format, "");
  }
} catch {
  // Never block host agent startup on hook error
  emitResult(format, "");
  process.exit(0);
}
