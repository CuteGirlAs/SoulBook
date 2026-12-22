---
name: soulbook
description: Portable, zero-dependency single-file SQLite+FTS5 memory, concept recall, pluggable evolving personality, and universal chat-import engine (soulbook.db). Use when an AI agent needs sub-millisecond recall (both literal and paraphrased) without breaking prompt KV-cache, bounded personality evolution with rollback, automatic forgetting/consolidation (dream), on-demand web learning, or importing chat logs from ChatGPT/Claude/WeChat/JSONL/TXT.
---

# SoulBook Skill (Universal CLI-First Memory & Persona Engine)

SoulBook stores any AI agent's entire memory, learned knowledge, and evolving personality in **one portable SQLite file (`soulbook.db`)** with built-in FTS5 indexing + bilingual concept-bridge recall. Zero external dependencies, zero background RAM, 100% prompt KV-cache preservation.

## Core CLI Commands (All support `--json` and `--dir <path>`)

```bash
soulbook setup [--dir <path>] [--preset assistant|engineer|companion] [--target auto|claude|cursor|codex|antigravity] # Wire skills + auto-hooks
soulbook uninstall [--target all|claude|cursor|codex|antigravity]      # Cleanly remove skills/hooks (keeps soulbook.db)
soulbook doctor [--dir <path>] [--json]                                # Verify Node, SQLite+FTS5, prefix & clients
soulbook init [--dir <path>] [--preset assistant|engineer|companion]   # Initialize soulbook.db
soulbook preset [assistant|engineer|companion]                         # Show or switch persona preset
soulbook prefix [--dir <path>] [--refresh]                             # Read compact frozen L0 session prefix
soulbook route "<query>" [--top 3] [--force] [--hybrid] [--json]       # <1ms casual gate + FTS5/concept/hybrid recall
soulbook embed [--force] [--json]                                      # Index optional semantic vectors (Ollama/OpenAI)
soulbook write --chapter <ch> --fact "<text>" [--title "..."] [--tags "a,b"] [--replaces "..."] [--json]
soulbook list [--chapter <ch>] [--level 1|2|3] [--limit 50] [--json]   # List active memories with IDs
soulbook forget <id> [--hard] [--json]                                 # Archive or delete a memory by ID
soulbook tune --set humor=+5,concise=+3 [--allow-custom] --reason "..."# Clamped ±8/step + auto rollback snapshot
soulbook rollback [snapshotId]                                         # Restore previous personality snapshot
soulbook dream [--decay-days 45] [--dry-run]                           # Merge duplicates & archive stale L1 noise
soulbook import <file-or-dir> [--format auto|chatgpt|claude|wechat|jsonl|text] [--mode ai|plan|heuristic] [--json]
soulbook ingest --stdin                                                # Commit structured JSON entries transactionally
soulbook learn "<query>" [--scope auto|cn|global]                      # Free zero-key web lookup (never auto-commits raw HTML)
soulbook export [--format json|md] [--out <file>]                      # Human-readable Markdown or JSON export
soulbook mcp [--dir <path>]                                            # Start stdio MCP server
soulbook serve [--port 3847] [--host 127.0.0.1] [--token <t>]          # Start OpenAPI 3.1 local HTTP server
```

## Four Operating Rules for Agents

1. **Fast-Path Gate (Zero Casual Overhead)**: Never call `soulbook route` on casual greetings, banter, or general knowledge. Call only when a prompt touches user-specific history, preferences, people, or unfamiliar topics (both literal and paraphrased queries work via concept-bridge recall).
2. **Cache-Frozen Session Prefix**: Inject `soulbook prefix` once at session start (or via `hooks/session-start.mjs`). Never mutate the system prompt mid-session—all writes commit atomically to SQLite without breaking KV-cache.
3. **Conflict Override & Bounded Evolution**: When a user's preference changes, pass `--replaces "<old keyword>"` to supersede the outdated entry cleanly. Adjust personality via `soulbook tune` (bounded `±8` per step with automatic rollback snapshots).
4. **Universal Chat Import (`import --mode plan` -> `ingest --stdin`)**: When importing ChatGPT, Claude, WeChat, or plain-text history without an external LLM key, run `soulbook import <file> --mode plan --json` to get clean chunks, distill key facts/preferences yourself, and pipe structured JSON into `soulbook ingest --stdin`.
