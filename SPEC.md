# SoulBook v2 Open Specification

## 1. Storage Standard (`soulbook.db`)
A single portable SQLite 3 database (`node:sqlite` built-in, zero external dependencies, WAL mode + `PRAGMA busy_timeout = 5000` for safe multi-agent concurrency):

- `entries`: Active, superseded, merged, and archived facts with confidence tiers (`L1 -> L2 -> L3`), tags, CJK-bigram + ASCII + concept-bridge token shadow column, and `last_hit_at` decay timestamps.
- `entries_fts`: FTS5 virtual table synced atomically on every insert, supersede, forget, merge, and archive.
- `chapters`: Auto-seeded default chapters (`01-people`, `02-prefs`, `03-memes`, `04-knowledge`) plus automatic registration of any custom chapters written via CLI/MCP/REST.
- `traits`: Pluggable continuous personality dimensions `[0..100]`, single-step clamped `[-8..+8]`:
  - `assistant` (default generic): `concise`, `proactive`, `warmth`, `directness`, `humor`, `rigor`
  - `engineer`: `concise`, `rigor`, `directness`, `proactive`, `humor`, `warmth`
  - `companion`: `clingy`, `cute`, `snark`, `talkative`, `proactive`, `gentle`
  - Custom dimensions supported via `allowCustom: true` / `--allow-custom`.
- `snapshots`: Automatic pre-evolution and pre-preset rollback checkpoints (max 30).
- `diary`: Growth reflection journal.
- `meta`: Schema migration flags (`concept_idx_v1`) and active `persona_preset`.

## 2. Protocol Guarantees
1. **Prefix-Freeze**: L0 session prefix is captured once at session start (`getFrozenPrefix()`) and never mutated by mid-session writes, preserving 100% LLM KV-cache hit rates.
2. **Zero-SQL Casual Gate**: Short greetings and fillers return `{ hit: false, reason: "casual" }` in `<0.1 ms` without querying SQLite.
3. **Dual-Pass Recall (Literal + Bilingual Concept Bridge)**: Exact FTS5 BM25 matching runs first; when fewer than `topK` hits match (and query length >= 4), a zero-dependency bilingual concept bridge catches paraphrased queries across core daily domains (drinks, food/diet, sleep, people, style, dev, media, AI, health, schedule).
4. **Full CRUD + Conflict Superseding**: Supports `write` (with `replaces` conflict superseding), `list`, `forget` (soft archive or hard delete by ID), and `dream` (duplicate merging + stale L1 decay).
5. **Interchange**: Lossless export to JSON/CSV/Markdown (`exportData`), and universal ingestion from ChatGPT, Claude, WeChat, JSONL, and plain text (`importSource` / `ingestBatch`).

## 3. Standard Interfaces
- **CLI**: `soulbook <cmd> [--dir <path>] [--json]` (strict flag validation, Node >=22.5 friendly guard, pipeable stdin/stdout, exit 0/1, plus `setup` & `doctor`).
- **MCP**: `soulbook mcp` / `soulbook-mcp` (JSON-RPC 2.0 stdio, protocol `2024-11-05`, 4 tools covering all read/write/forget/preset/learn/import ops).
- **REST**: `soulbook serve` (OpenAPI 3.1 spec at `openapi.json` and `/v1/openapi.json`, Bearer token auth).
- **Hooks**: `hooks/session-start.mjs` (auto-inject frozen L0 prefix) and `hooks/prompt-recall.mjs` (0-token casual skip + auto-inject relevant memories).
