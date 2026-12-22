#!/usr/bin/env node
import { createInterface } from "node:readline";
import path from "node:path";
import os from "node:os";

import { SoulBookDB } from "./db.mjs";
import { importSource } from "./importer.mjs";
import { learnTopic, fetchPublicUrl } from "./web-learn.mjs";

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = { name: "soulbook-mcp", version: "2.1.0" };

function resolveBookDir(argv) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dir" && argv[i + 1]) return argv[i + 1];
    if (arg.startsWith("--dir=")) return arg.slice("--dir=".length);
  }
  if (process.env.SOULBOOK_DIR && process.env.SOULBOOK_DIR.trim()) {
    return process.env.SOULBOOK_DIR.trim();
  }
  return path.join(os.homedir(), ".soulbook");
}

const bookDir = resolveBookDir(process.argv.slice(2));
const db = new SoulBookDB(bookDir).open();

const TOOLS = [
  {
    name: "soulbook_lookup",
    description:
      "Read from SoulBook. Ops: route (fast-path + recall), list (list active entries with IDs), chapter (read a chapter), view (summary/traits/chapters/diary/snapshots/prefix), prefix (get/refresh frozen L0 session prefix).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        op: { type: "string", enum: ["route", "list", "chapter", "view", "prefix"] },
        query: { type: "string" },
        chapter: { type: "string" },
        section: { type: "string" },
        level: { type: "integer", minimum: 1, maximum: 3 },
        limit: { type: "integer", minimum: 1 },
        refresh: { type: "boolean" },
        force: { type: "boolean" },
        hybrid: { type: "boolean" },
        topK: { type: "integer", minimum: 1 },
      },
      required: ["op"],
    },
  },
  {
    name: "soulbook_write",
    description:
      "Mutate SoulBook. Ops: write (create/reinforce/override entry), forget (archive/delete entry by ID), tune (bounded ±8 persona evolution), preset (switch assistant/engineer/companion), reflect (save diary + entries + traits), dream (merge duplicates + decay stale L1), rollback (restore persona snapshot).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        op: {
          type: "string",
          enum: ["write", "forget", "tune", "preset", "reflect", "dream", "rollback"],
        },
        id: { type: "string" },
        hard: { type: "boolean" },
        purge: { type: "boolean" },
        preset: { type: "string" },
        allowCustom: { type: "boolean" },
        chapter: { type: "string" },
        title: { type: "string" },
        fact: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        delta: { type: "number" },
        replaces: { type: "string" },
        changes: { type: "object", additionalProperties: { type: "number" } },
        reason: { type: "string" },
        summary: { type: "string" },
        entries: { type: "array", items: { type: "object" } },
        snapshotId: { type: "string" },
        decayDays: { type: "integer", minimum: 0 },
        dryRun: { type: "boolean" },
      },
      required: ["op"],
    },
  },
  {
    name: "soulbook_learn",
    description:
      "On-demand zero-key web lookup from domestic + global sources, or fetch a specific public URL.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: { type: "string" },
        url: { type: "string" },
        scope: { type: "string", enum: ["auto", "cn", "global"] },
      },
    },
  },
  {
    name: "soulbook_import",
    description:
      "Import ChatGPT/Claude/WeChat/JSONL/TXT chat logs into SoulBook, or bulk ingest structured entries.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        inputPath: { type: "string" },
        format: { type: "string" },
        mode: { type: "string" },
        dryRun: { type: "boolean" },
        entries: { type: "array", items: { type: "object" } },
      },
    },
  },
];

async function handleLookup(args = {}) {
  const { op } = args;
  switch (op) {
    case "route":
      if (args.hybrid || process.env.SOULBOOK_EMBED_URL || process.env.OLLAMA_EMBED_MODEL) {
        return await db.routeHybrid(args.query, { topK: args.topK, force: args.force });
      }
      return db.route(args.query, { topK: args.topK, force: args.force });
    case "list": {
      const items = db.listEntries({
        chapter: args.chapter,
        level: args.level,
        limit: args.limit ?? 50,
      });
      return { ok: true, count: items.length, items };
    }
    case "chapter":
      return db.readChapter(args.chapter);
    case "view":
      return db.view(args.section || args.chapter || "summary");
    case "prefix":
      return {
        ok: true,
        prefix: args.refresh ? db.refreshPrefix() : db.getFrozenPrefix(),
      };
    default:
      throw new Error(`Unknown lookup op: ${op}`);
  }
}

function handleWrite(args = {}) {
  const { op } = args;
  switch (op) {
    case "write":
      return db.write({
        chapter: args.chapter,
        title: args.title,
        fact: args.fact,
        tags: args.tags,
        delta: args.delta,
        replaces: args.replaces,
        source: "mcp",
      });
    case "forget":
      return db.forget(args.id, { hard: Boolean(args.hard), purge: Boolean(args.purge) });
    case "preset":
      return db.applyPreset(args.preset, { reason: args.reason || "mcp preset" });
    case "tune": {
      const changes =
        typeof args.changes === "string"
          ? JSON.parse(args.changes)
          : (args.changes || {});
      return db.tune({
        changes,
        reason: args.reason || "mcp",
        allowCustom: Boolean(args.allowCustom),
      });
    }
    case "reflect":
      return db.reflect({
        summary: args.summary,
        entries: args.entries,
        changes: args.changes,
        reason: args.reason,
      });
    case "dream":
      return db.dream({ decayDays: args.decayDays, dryRun: args.dryRun });
    case "rollback":
      return db.rollback(args.snapshotId || "");
    default:
      throw new Error(`Unknown write op: ${op}`);
  }
}

async function handleLearn(args = {}) {
  const { query, url, scope } = args;
  if (url) {
    return await fetchPublicUrl(url);
  }
  if (!query) throw new Error("Provide either 'query' or 'url'");
  return await learnTopic(query, { scope: scope || "auto" });
}

async function handleImport(args = {}) {
  const { inputPath, format, mode, dryRun, entries } = args;
  if (Array.isArray(entries)) {
    return db.ingestBatch(entries, { source: "mcp" });
  }
  if (!inputPath) throw new Error("Provide 'inputPath' or 'entries'");
  return await importSource(db, inputPath, { format, mode, dryRun });
}

async function callTool(name, args) {
  switch (name) {
    case "soulbook_lookup":
      return await handleLookup(args);
    case "soulbook_write":
      return await handleWrite(args);
    case "soulbook_learn":
      return await handleLearn(args);
    case "soulbook_import":
      return await handleImport(args);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function writeJson(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function stringifyResult(value) {
  try {
    return JSON.stringify(value ?? null);
  } catch {
    return JSON.stringify({ error: "unserializable result" });
  }
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;

  if (typeof method !== "string") return;

  // Notifications never receive a response.
  if (method.startsWith("notifications/")) return;

  const hasId = id !== undefined && id !== null;

  try {
    let result;
    switch (method) {
      case "initialize":
        result = {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        };
        break;

      case "ping":
        result = {};
        break;

      case "tools/list":
        result = { tools: TOOLS };
        break;

      case "tools/call": {
        const name = params?.name;
        const args = params?.arguments ?? {};
        try {
          const value = await callTool(name, args);
          result = {
            content: [{ type: "text", text: stringifyResult(value) }],
          };
        } catch (err) {
          result = {
            content: [
              {
                type: "text",
                text: String(err?.message ?? err ?? "tool error"),
              },
            ],
            isError: true,
          };
        }
        break;
      }

      default:
        if (hasId) {
          writeJson({
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Method not found: ${method}` },
          });
        }
        return;
    }

    if (hasId) {
      writeJson({ jsonrpc: "2.0", id, result });
    }
  } catch (err) {
    if (hasId) {
      writeJson({
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: String(err?.message ?? err) },
      });
    }
  }
}

let closing = false;
async function closeDb() {
  if (closing) return;
  closing = true;
  try {
    await db?.close?.();
  } catch {
    /* ignore */
  }
}

const rl = createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
  terminal: false,
});

let chain = Promise.resolve();

rl.on("line", (line) => {
  if (!line || !line.trim()) return;
  chain = chain.then(async () => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      writeJson({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }
    await handleMessage(msg);
  });
});

rl.on("close", () => {
  chain.finally(async () => {
    await closeDb();
    process.exitCode = 0;
  });
});

async function handleSignal() {
  await chain.catch(() => {});
  await closeDb();
  process.exit(0);
}

process.on("SIGINT", handleSignal);
process.on("SIGTERM", handleSignal);
