#!/usr/bin/env node
/**
 * SoulBook SessionStart Hook (zero-dependency, <25ms)
 * Injects the cache-frozen L0 prefix once at session start so the AI always
 * knows your active persona & memory chapters without manual prompting.
 *
 * Usage in Claude Code / Antigravity hooks:
 *   node /path/to/SoulBook/hooks/session-start.mjs --dir ~/.soulbook
 */
import path from "node:path";
import os from "node:os";
import { SoulBookDB } from "../src/db.mjs";

function parseDir(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--dir" && argv[i + 1]) return argv[i + 1];
    if (argv[i].startsWith("--dir=")) return argv[i].slice(6);
  }
  return process.env.SOULBOOK_DIR || path.join(os.homedir(), ".soulbook");
}

try {
  const dir = parseDir(process.argv.slice(2));
  const db = new SoulBookDB(dir);
  const prefix = db.getFrozenPrefix();
  const stats = db.stats();
  db.close();
  if (prefix) {
    process.stdout.write(
      `[SoulBook Session Prefix · ${stats.entries.active} active memories · preset=${stats.preset}]\n${prefix}\n`
    );
  }
} catch {
  // Never block host agent startup on hook error
  process.exit(0);
}
