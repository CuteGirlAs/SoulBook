#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { SoulBookDB } from "./db.mjs";
import { importSource } from "./importer.mjs";
import { learnTopic, fetchPublicUrl } from "./web-learn.mjs";
import { startServer } from "./server.mjs";
import { runSetup, runDoctor, runUninstall } from "./setup.mjs";

const VERSION = "2.1.0";
const BOOLEAN_FLAGS = new Set([
  "json", "force", "refresh", "dry-run", "stdin", "help", "allow-custom", "yes", "hard", "purge", "version", "hybrid", "no-hooks",
]);

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "-h" || arg === "--help") {
      flags.help = true;
      i++;
      continue;
    }
    if (arg === "-v" || arg === "--version") {
      flags.version = true;
      i++;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      let key;
      let value;
      if (eq !== -1) {
        key = arg.slice(2, eq);
        value = arg.slice(eq + 1);
        if (!BOOLEAN_FLAGS.has(key) && value === "") {
          throw new Error(`Flag --${key} requires a non-empty value`);
        }
      } else {
        key = arg.slice(2);
        if (BOOLEAN_FLAGS.has(key)) {
          value = true;
        } else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
          value = argv[i + 1];
          i++;
        } else {
          throw new Error(`Flag --${key} requires a value`);
        }
      }
      if (flags[key] !== undefined) {
        if (!Array.isArray(flags[key])) flags[key] = [flags[key]];
        flags[key].push(value);
      } else {
        flags[key] = value;
      }
    } else {
      positional.push(arg);
    }
    i++;
  }
  return { flags, positional };
}

function isJson(flags) {
  if (!flags.json) return false;
  return flags.json !== "false" && flags.json !== "0";
}

function emit(json, data, human) {
  if (json) process.stdout.write(JSON.stringify(data) + "\n");
  else process.stdout.write(human + "\n");
}

function fail(message, json) {
  if (json) process.stdout.write(JSON.stringify({ ok: false, error: message }) + "\n");
  else process.stderr.write(`error: ${message}\n`);
  process.exit(1);
}

function formatStats(stats) {
  if (!stats || typeof stats !== "object") return String(stats ?? "(no stats)");
  const lines = [];
  for (const [k, v] of Object.entries(stats)) {
    if (v !== null && typeof v === "object") lines.push(`${k}: ${JSON.stringify(v)}`);
    else lines.push(`${k}: ${v}`);
  }
  return lines.join("\n");
}

function formatRoute(result) {
  const lines = [];
  if (result?.reason === "casual" || result?.fastPath) {
    lines.push("(~ casual fast-path: skipped DB)");
    return lines.join("\n");
  }
  const hits = result?.items ?? result?.hits ?? result?.results ?? [];
  if (!Array.isArray(hits) || hits.length === 0) {
    lines.push("(no memories found)");
    return lines.join("\n");
  }
  for (const h of hits) {
    const id = h.id ?? "?";
    const score = h.score != null ? ` [${Number(h.score).toFixed(2)}]` : "";
    const title = h.title ? `${h.title}: ` : "";
    const text = h.fact ?? h.text ?? h.content ?? "";
    lines.push(`- ${id}${score}: ${title}${text}`);
  }
  return lines.join("\n");
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function closeDb(db) {
  if (!db || typeof db.close !== "function") return;
  try {
    const r = db.close();
    if (r && typeof r.then === "function") await r;
  } catch {
    /* swallow close errors */
  }
}

function showHelp() {
  process.stdout.write(`SoulBook v2 CLI

Usage: soulbook <command> [options]

Global options:
  --dir <path>        Data directory (default: ~/.soulbook, env SOULBOOK_DIR)
  --json              Strict machine-readable JSON on stdout (exit 0 ok / 1 error)

Commands:
  init [--preset assistant|engineer|companion]  Initialize/open soulbook.db
  preset [assistant|engineer|companion]         Show or switch persona preset
  status                                        Print database stats
  prefix [--refresh]                            Print frozen L0 session prefix
  route <query> [--top 3] [--force] [--hybrid]  Fast-path gate + FTS5/concept/hybrid recall
  embed [--force]                               Index optional semantic vectors (Ollama/OpenAI)
  write --fact <text> [--chapter 02-prefs] [--title <t>]
        [--tags a,b] [--replaces <id-or-keyword>] [--delta 1]
  list [--chapter <ch>] [--level 1|2|3] [--limit 50]
  forget <id> [--hard|--purge]                  Archive, delete row (--hard), or vacuum/wipe (--purge)
  tune --set humor=+5,concise=+3 [--reason <r>] [--allow-custom]
  rollback [snapshotId]
  dream [--decay-days 45] [--dry-run]
  import <path> [--format auto|chatgpt|claude|wechat|jsonl|text]
                [--mode auto|ai|plan|heuristic] [--allow-custom]
                [--dry-run] [--max-chunks 20]
  ingest [--stdin] [--file <json>] [--allow-custom]
  export [--format json|md] [--out <file>]
  learn <query> [--url <u>]... [--scope auto|cn|global]
  setup [--target auto|claude|cursor|codex|antigravity] [--dir <path>] [--preset <p>] [--no-hooks]
  uninstall [--target all|claude|cursor|codex|antigravity] [--dry-run]
  demo                                          Run a 3-second zero-setup interactive showcase (temp DB)
  doctor                                        Run full environment & DB self-check
  migrate-v1 <v1StateJsonPath>                  Import v1 state.json
  serve [--port 3847] [--host 127.0.0.1] [--token <t>]  Bearer auth mandatory (auto-generates random token on loopback if omitted)
  mcp                                           Run MCP server (reads process.argv)
  help                                          This message
`);
}

async function main() {
  const rawArgv = process.argv.slice(2);
  const earlyJson = rawArgv.includes("--json");
  let flags, positional;
  try {
    ({ flags, positional } = parseArgs(rawArgv));
  } catch (err) {
    fail(err?.message ?? String(err), earlyJson);
  }
  const cmd = positional.shift();

  if (flags.version && !cmd) {
    emit(isJson(flags), { ok: true, name: "soulbook-ai", version: VERSION }, `soulbook-ai v${VERSION}`);
    process.exit(0);
  }

  if (!cmd || cmd === "help" || flags.help) {
    showHelp();
    process.exit(0);
  }

  const json = isJson(flags);
  const dir =
    (typeof flags.dir === "string" && flags.dir) ||
    process.env.SOULBOOK_DIR ||
    path.join(os.homedir(), ".soulbook");

  // Long-running commands: do NOT open/close a DB handle here.
  if (cmd === "serve") {
    const srv = await startServer({
      dir,
      port: Number(flags.port ?? 3847),
      host: flags.host ?? "127.0.0.1",
      token: flags.token,
      json,
    });
    if (json) {
      process.stdout.write(JSON.stringify({ ok: true, url: srv.url, token: srv.token, generatedToken: srv.generatedToken }) + "\n");
    } else {
      process.stdout.write(`✓ SoulBook HTTP API listening at ${srv.url}\n`);
      if (srv.generatedToken) {
        process.stdout.write(`  Generated Bearer token (pass --token to set explicitly): ${srv.token}\n`);
      } else {
        process.stdout.write(`  Bearer auth enabled (using configured --token)\n`);
      }
    }
    return;
  }

  if (cmd === "demo") {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "soulbook-demo-"));
    try {
      const demoDb = new SoulBookDB(tmpDir, { preset: "assistant" });
      const prefixBefore = demoDb.getFrozenPrefix();
      const w1 = demoDb.write({
        chapter: "02-prefs",
        title: "Drinks",
        fact: "Loves iced Americano while coding late at night.",
        tags: ["coffee", "drink"],
      });
      const w2 = demoDb.write({
        chapter: "02-prefs",
        title: "Drinks",
        fact: "Quit coffee; now drinks unsweetened oolong tea (previously iced Americano).",
        tags: ["tea", "drink"],
        replaces: "coffee",
      });
      const prefixAfter = demoDb.getFrozenPrefix();
      const casual = demoDb.route("哈哈");
      const recallEn = demoDb.route("Pulling an all-nighter, what beverage should I grab?");
      const recallZh = demoDb.route("晚上熬夜提神推荐点饮料");
      const tuned = demoDb.tune({ changes: { humor: 6, concise: 4 }, reason: "demo tune" });
      const traitsAfterTune = demoDb.view("traits");
      const rolled = demoDb.rollback();
      const traitsAfterRollback = demoDb.view("traits");
      const stats = demoDb.stats();
      demoDb.close();

      const payload = {
        ok: true,
        prefixFrozenUnchanged: prefixBefore === prefixAfter,
        prefixChars: prefixBefore.length,
        oldEntryId: w1.entry.id,
        newEntryId: w2.entry.id,
        superseded: w2.superseded ?? 0,
        casualGate: { hit: casual.hit, reason: casual.reason, ms: Number(casual.ms.toFixed(4)) },
        paraphrasedRecallEn: { hit: recallEn.hit, ms: Number(recallEn.ms.toFixed(2)), topFact: recallEn.items?.[0]?.fact ?? "" },
        paraphrasedRecallZh: { hit: recallZh.hit, ms: Number(recallZh.ms.toFixed(2)), topFact: recallZh.items?.[0]?.fact ?? "" },
        personaEvolution: { snapshotId: tuned.snapshotId, afterTune: traitsAfterTune, afterRollback: traitsAfterRollback, rolledBack: rolled.ok },
        dbBytes: stats.dbBytes,
      };

      const human = [
        "SoulBook v2.1 — 3-Second Interactive Showcase (temporary DB, auto-cleaned)",
        "",
        `1) Write & Conflict Override`,
        `   Old: "Loves iced Americano" -> Superseded cleanly (${w2.superseded ?? 1} old entry archived)`,
        `   New: "${w2.entry.fact}"`,
        `2) Prompt KV-Cache Safety`,
        `   Frozen L0 prefix: ${prefixBefore.length} chars · Mid-session mutations: ${prefixBefore === prefixAfter ? "0 (100% cache preserved)" : "mutated"}`,
        `3) Zero-SQL Casual Chat Gate`,
        `   Query: "哈哈" -> skipped in ${casual.ms.toFixed(3)} ms (0 SQL, 0 tokens)`,
        `4) Zero-Keyword-Overlap Bilingual Recall (0 external dependencies)`,
        `   EN: "Pulling an all-nighter, what beverage should I grab?" -> ${recallEn.hit ? `HIT (${recallEn.ms.toFixed(2)} ms): ${recallEn.items[0].fact}` : "MISS"}`,
        `   ZH: "晚上熬夜提神推荐点饮料" -> ${recallZh.hit ? `HIT (${recallZh.ms.toFixed(2)} ms): ${recallZh.items[0].fact}` : "MISS"}`,
        `5) Bounded Persona Evolution & Instant Rollback`,
        `   humor: ${traitsAfterRollback.humor} -> ${traitsAfterTune.humor} (+6) -> rolled back to ${traitsAfterRollback.humor}`,
        "",
        `Ready to install for your own AI agents? Run:`,
        `  node bin/soulbook.mjs setup --dir ~/.soulbook --preset assistant`,
      ].join("\n");

      emit(json, payload, human);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    return;
  }

  if (cmd === "mcp") {
    await import("./mcp.mjs");
    return;
  }

  if (cmd === "setup") {
    const res = runSetup({
      dir,
      target: typeof flags.target === "string" ? flags.target : "auto",
      preset: typeof flags.preset === "string" ? flags.preset : "",
      dryRun: Boolean(flags["dry-run"]),
      installHooks: !Boolean(flags["no-hooks"]),
      homeDir: typeof flags.home === "string" ? flags.home : undefined,
    });
    const lines = [
      `✓ SoulBook setup ${res.dryRun ? "(dry-run) " : ""}complete`,
      `  DB: ${res.db.dbPath} (preset: ${res.db.preset})`,
      `  Skills wired: ${res.installed.length ? res.installed.map((i) => `${i.name} -> ${i.skillFile}`).join("; ") : "(none auto-detected; pass --target claude|cursor|codex|antigravity|all)"}`,
      `  Auto-Hooks wired: ${res.hooksInstalled?.length ? res.hooksInstalled.map((h) => `${h.name} -> ${h.file}`).join("; ") : "(none / --no-hooks)"}`,
      `  MCP snippet: ${JSON.stringify(res.mcpConfig)}`,
    ];
    emit(json, res, lines.join("\n"));
    return;
  }

  if (cmd === "uninstall") {
    const res = runUninstall({
      target: typeof flags.target === "string" ? flags.target : "all",
      dryRun: Boolean(flags["dry-run"]),
      homeDir: typeof flags.home === "string" ? flags.home : undefined,
    });
    const lines = [
      `✓ SoulBook uninstall ${res.dryRun ? "(dry-run) " : ""}complete`,
      `  Removed: ${res.removed.length ? res.removed.map((r) => `${r.client}:${r.kind} (${r.path})`).join("; ") : "(nothing installed)"}`,
      `  Note: ${res.note}`,
    ];
    emit(json, res, lines.join("\n"));
    return;
  }

  if (cmd === "doctor") {
    const res = runDoctor({
      dir,
      homeDir: typeof flags.home === "string" ? flags.home : undefined,
    });
    const lines = [
      `SoulBook Doctor (${res.ok ? "ALL CHECKS PASSED" : "ISSUES FOUND"})`,
      ...res.checks.map((c) => `  ${c.ok ? "✓" : "✗"} [${c.id}] ${c.detail}`),
    ];
    emit(json, res, lines.join("\n"));
    if (!res.ok) process.exit(1);
    return;
  }

  // Everything else works through a SoulBookDB handle.
  let db;
  try {
    db = new SoulBookDB(dir, {
      preset: typeof flags.preset === "string" ? flags.preset : undefined,
    });
  } catch (err) {
    fail(`failed to open db at ${dir}: ${err?.message ?? err}`, json);
  }

  try {
    switch (cmd) {
      case "init": {
        try {
          fs.mkdirSync(dir, { recursive: true });
        } catch {
          /* dir may already exist */
        }
        if (typeof flags.preset === "string" && flags.preset !== db.getPreset()) {
          db.applyPreset(flags.preset, { reason: "init" });
        }
        const stats = typeof db.stats === "function" ? db.stats() : {};
        emit(
          json,
          { ok: true, dir, preset: db.getPreset(), stats },
          `✓ SoulBook ready at ${dir} (preset: ${db.getPreset()})\n${formatStats(stats)}`
        );
        break;
      }

      case "preset": {
        const name = positional[0] ?? (typeof flags.preset === "string" ? flags.preset : "");
        if (!name) {
          const cur = db.getPreset();
          const traits = db.view("traits");
          emit(
            json,
            { ok: true, preset: cur, traits, available: ["assistant", "engineer", "companion"] },
            `Current preset: ${cur}\nTraits: ${JSON.stringify(traits)}\nAvailable: assistant, engineer, companion`
          );
        } else {
          const res = db.applyPreset(name, { reason: flags.reason ?? "cli preset" });
          emit(json, res, `✓ Switched preset to ${res.preset} (${res.label})`);
        }
        break;
      }

      case "status": {
        const stats = typeof db.stats === "function" ? db.stats() : {};
        emit(json, { ok: true, stats }, formatStats(stats));
        break;
      }

      case "prefix": {
        const refresh = Boolean(flags.refresh);
        const text = refresh ? db.refreshPrefix() : db.getFrozenPrefix();
        emit(json, { ok: true, prefix: text, chars: text.length }, text);
        break;
      }

      case "route": {
        const query = positional.join(" ").trim();
        if (!query) throw new Error("route <query> required");
        const topK = Number(flags.top ?? flags.topK ?? 3);
        const force = Boolean(flags.force);
        const useHybrid = Boolean(flags.hybrid || process.env.SOULBOOK_EMBED_URL || process.env.OLLAMA_EMBED_MODEL);
        const result = useHybrid
          ? await db.routeHybrid(query, { topK, force })
          : db.route(query, { topK, force });
        emit(json, { ok: true, ...(result ?? {}) }, formatRoute(result));
        break;
      }

      case "embed": {
        const force = Boolean(flags.force);
        const result = await db.reindexEmbeddings({ force });
        if (!result.ok) throw new Error(result.message || "embed failed");
        emit(
          json,
          result,
          `✓ Embedded ${result.indexed} entries (${result.model}, total active: ${result.totalActive})`
        );
        break;
      }

      case "write": {
        const fact = flags.fact;
        if (!fact || typeof fact !== "string") throw new Error("--fact <text> is required");
        const tags = flags.tags
          ? String(flags.tags)
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : [];
        const result = db.write({
          fact,
          chapter: flags.chapter ?? "02-prefs",
          title: flags.title ?? null,
          tags,
          replaces: flags.replaces ?? null,
          delta: flags.delta !== undefined ? Number(flags.delta) : 1,
        });
        const id = result?.entry?.id ?? result?.id ?? "memory";
        emit(
          json,
          { ok: true, ...(result ?? {}) },
          `✓ Wrote ${id}: ${String(fact).slice(0, 68)}`
        );
        break;
      }

      case "list": {
        const chapter = typeof flags.chapter === "string" ? flags.chapter : undefined;
        const level = flags.level !== undefined ? Number(flags.level) : undefined;
        const limit = flags.limit !== undefined ? Number(flags.limit) : 50;
        if (level !== undefined && !Number.isFinite(level)) throw new Error("--level must be a number");
        if (!Number.isFinite(limit) || limit < 1) throw new Error("--limit must be a positive number");
        const items = db.listEntries({ chapter, level, limit });
        const human = items.length
          ? items
              .map(
                (it) =>
                  `- ${it.id} [${it.chapter} · L${it.level}] ${it.title ? `${it.title}: ` : ""}${it.fact}`
              )
              .join("\n")
          : "(no active memories)";
        emit(json, { ok: true, count: items.length, items }, human);
        break;
      }

      case "forget": {
        const id = positional[0] ?? (typeof flags.id === "string" ? flags.id : "");
        if (!id) throw new Error("forget <id> is required (run `soulbook list` to view IDs)");
        const hard = Boolean(flags.hard);
        const purge = Boolean(flags.purge);
        const result = db.forget(id, { hard, purge });
        if (!result.ok) throw new Error(result.message || `entry not found: ${id}`);
        const label = result.kind === "purged" ? "Purged (vacuumed)" : result.kind === "deleted" ? "Deleted" : "Archived";
        emit(json, result, `✓ ${label} ${id}`);
        break;
      }

      case "tune": {
        if (!flags.set) throw new Error("--set <k=v,...> is required");
        const sets = {};
        for (const pair of String(flags.set).split(",")) {
          const idx = pair.indexOf("=");
          if (idx === -1) throw new Error(`Invalid --set item: ${pair}`);
          const k = pair.slice(0, idx).trim();
          const v = Number(pair.slice(idx + 1));
          if (!k || Number.isNaN(v)) throw new Error(`Invalid --set item: ${pair}`);
          sets[k] = v;
        }
        const result = db.tune({
          changes: sets,
          reason: flags.reason ?? "",
          allowCustom: Boolean(flags["allow-custom"]),
        });
        const summary = Object.entries(result?.applied ?? {})
          .map(([k, v]) => `${k}${v >= 0 ? "+" : ""}${v}`)
          .join(", ") || "no changes";
        emit(json, { ok: true, ...(result ?? {}) }, `✓ Tuned (${result?.snapshotId ?? "snap"}): ${summary}`);
        break;
      }

      case "rollback": {
        const snapshotId = positional[0] ?? flags.snapshot ?? null;
        const result = db.rollback(snapshotId);
        const label = result?.snapshotId ?? snapshotId ?? "latest";
        emit(json, { ok: true, ...(result ?? {}) }, `✓ Rolled back to ${label}`);
        break;
      }

      case "dream": {
        const decayDays = Number(flags["decay-days"] ?? 45);
        const dryRun = Boolean(flags["dry-run"]);
        const result = db.dream({ decayDays, dryRun });
        const human = `✓ Dream${dryRun ? " (dry-run)" : ""}: ${JSON.stringify(result ?? {})}`;
        emit(json, { ok: true, ...(result ?? {}) }, human);
        break;
      }

      case "import": {
        const src = positional[0];
        if (!src) throw new Error("import <path> required");
        const result = await importSource(db, src, {
          format: flags.format ?? "auto",
          mode: flags.mode ?? "auto",
          dryRun: Boolean(flags["dry-run"]),
          maxChunks: Number(flags["max-chunks"] ?? 20),
          allowCustomTraits: Boolean(flags["allow-custom"]),
        });
        if (!result?.ok) throw new Error(result?.error || "import failed");
        const count = result?.extractedCount ?? result?.chunks?.length ?? 0;
        const warnLine = result?.warning ? `\n⚠ ${result.warning}` : "";
        const human = (result?.mode === "plan"
          ? `✓ Import plan ready: ${result.totalTurns} turns -> ${result.chunks.length} chunks`
          : result?.dryRun
            ? `✓ Import dry-run (${result.mode}): ${count} entries extracted from ${result.totalTurns} turns`
            : `✓ Imported (${result.mode}): ${count} entries from ${result.totalTurns} turns`) + warnLine;
        emit(json, result, human);
        break;
      }

      case "ingest": {
        let raw;
        if (flags.stdin) raw = await readStdin();
        else if (flags.file && typeof flags.file === "string")
          raw = fs.readFileSync(flags.file, "utf8");
        else throw new Error("ingest requires --stdin or --file <json>");

        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch (err) {
          throw new Error(`invalid JSON: ${err.message}`);
        }

        const entries = Array.isArray(parsed) ? parsed : parsed?.entries;
        if (!Array.isArray(entries))
          throw new Error("ingest JSON must be an array or {entries: [...]}");
        const traitHints = parsed?.traitHints ?? parsed?.trait_hints;

        const result = db.ingestBatch(entries, { source: "ingest" });
        const tune = traitHints && typeof traitHints === "object" && Object.keys(traitHints).length
          ? db.tune({ changes: traitHints, reason: "ingest", allowCustom: Boolean(flags["allow-custom"]) })
          : null;
        emit(
          json,
          { ok: true, count: entries.length, ...(result ?? {}), ...(tune ? { tune } : {}) },
          `✓ Ingested ${entries.length} ${entries.length === 1 ? "entry" : "entries"}`
        );
        break;
      }

      case "export": {
        const format = flags.format ?? "json";
        const result = db.exportData({ format });
        const text =
          typeof result === "string"
            ? result
            : format === "md"
              ? String(result?.md ?? result?.markdown ?? result?.data ?? "")
              : JSON.stringify(result, null, 2);

        if (flags.out && typeof flags.out === "string") {
          fs.writeFileSync(flags.out, text, "utf8");
          const bytes = Buffer.byteLength(text);
          emit(
            json,
            { ok: true, out: flags.out, format, bytes },
            `✓ Exported ${format} to ${flags.out} (${bytes} bytes)`
          );
        } else if (json) {
          process.stdout.write(
            JSON.stringify({ ok: true, format, data: format === "md" ? text : result }) + "\n"
          );
        } else {
          process.stdout.write(text + (text.endsWith("\n") ? "" : "\n"));
        }
        break;
      }

      case "learn": {
        const query = positional.join(" ").trim();
        if (!query) throw new Error("learn <query> required");
        const urls = flags.url
          ? Array.isArray(flags.url)
            ? flags.url.map(String)
            : [String(flags.url)]
          : [];

        const fetched = [];
        for (const u of urls) {
          try {
            const content = await fetchPublicUrl(u);
            fetched.push({ url: u, ...(content ?? {}) });
          } catch (err) {
            fetched.push({ url: u, error: err?.message ?? String(err) });
          }
        }

        const result = await learnTopic(query, {
          scope: flags.scope ?? "auto",
        });
        const sources = Array.isArray(result?.sourcesUsed) ? result.sourcesUsed.join(", ") : "";
        const body = result?.text || result?.error || "(no results)";
        const human = `✓ Learned "${query}" (${result?.elapsedMs ?? 0}ms${sources ? ` · ${sources}` : ""})\n\n${body}`;
        emit(json, { ok: true, ...(result ?? {}), fetched }, human);
        break;
      }

      case "migrate-v1": {
        const statePath = positional[0];
        if (!statePath) throw new Error("migrate-v1 <v1StateJsonPath> required");
        if (typeof db.migrateFromV1 !== "function")
          throw new Error("db.migrateFromV1 is not implemented");
        const result = db.migrateFromV1(statePath);
        emit(
          json,
          { ok: true, ...(result ?? {}) },
          `✓ Migrated v1 state from ${statePath}`
        );
        break;
      }

      default:
        throw new Error(`unknown command: ${cmd} (try: soulbook help)`);
    }
  } catch (err) {
    await closeDb(db);
    fail(err?.message ?? String(err), json);
  }

  await closeDb(db);
}

main().catch((err) => {
  const json = process.argv.some((a) => a === "--json");
  fail(err?.stack ?? err?.message ?? String(err), json);
});
