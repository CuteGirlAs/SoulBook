<div align="center">

# SoulBook

**Own your AI's memory & evolving personality in ONE portable file (`soulbook.db`).**

Import your ChatGPT, Claude, or WeChat history in 30 seconds. Plug into Claude Code, Cursor, Codex, Antigravity, or any AI companion — **zero external dependencies, zero Docker, 100% prompt KV-cache safe.**

[English](README.md) · [简体中文](README.zh-CN.md) · [AI-Agent 30s Install](INSTALL_FOR_AI.md) · [Open Spec](SPEC.md) · [OpenAPI 3.1](openapi.json)

</div>

---

## The 10-Second "Aha!" Moment

1. **In AI App A** (e.g., Claude Code or your desktop companion), you mention:
   > *"I quit coffee—only drinking unsweetened oolong tea now."*
2. **In AI App B** (e.g., Cursor or Antigravity, sharing the same `soulbook.db`), you ask a **paraphrased question** with zero overlapping keywords:
   > *"Pulling an all-nighter, what drink should I grab to stay awake?"*
3. **SoulBook recalls in <2 ms** — without dumping your whole history into the prompt and without breaking LLM KV-cache:
   > `✓ [02-prefs] Quit coffee, now drinks unsweetened oolong tea (previously iced Americano).`

Copy **one `soulbook.db` file** to a new laptop or a new AI client, and your AI already knows you.

---

## Why SoulBook? (Honest Comparison)

| Capability | Plain Markdown Files | Heavy Vector Stacks (Mem0 / Zep) | **SoulBook** |
| :--- | :--- | :--- | :--- |
| **Dependencies & Setup** | None | Docker / Qdrant / Cloud APIs | **0 external deps** (Node 22.5+ built-in SQLite+FTS5) |
| **Portability** | Scattered `.md` files | DB migration / vendor lock-in | **Single `soulbook.db` file** (copy & go) |
| **LLM Prompt KV-Cache** | Breaks on every edit | Varies | **100% preserved** (frozen ~68-char L0 prefix) |
| **Casual Chat Overhead** | Scans/injects anyway | Embedding API call + latency | **0 SQL · `0.005 ms` · 0 tokens** (100% skip rate) |
| **Paraphrased Recall** | Literal grep only | Cloud/local embeddings | **Built-in bilingual concept bridge + opt-in Ollama/OpenAI Hybrid Vectors** |
| **Bring Existing History** | Manual copy-paste | Custom scripts | **Built-in ChatGPT / Claude / WeChat / JSONL / TXT importer** |
| **Personality Evolution** | Static prompt | None | **Pluggable presets (`assistant`/`engineer`/`companion`) + `±8` guardrails + rollback** |
| **Auto-Trigger Hooks** | Manual prompting | SDK wiring | **Drop-in `SessionStart` & `UserPromptSubmit` hooks** |

---

## Architecture

```mermaid
flowchart LR
  H["ChatGPT / Claude / WeChat / TXT"] -->|"soulbook import"| DB[("soulbook.db\nSQLite WAL + FTS5 + Optional Float32 Vectors")]
  W["On-Demand Web Learn\n(Zero-Key Domestic + Global)"] -->|"soulbook learn"| DB
  DB -->|"0.005ms Casual Gate\n+ FTS5 / Concept / Hybrid RRF"| I1["UNIX --json CLI & SKILL.md"]
  DB --> I2["MCP Server (soulbook-mcp)"]
  DB --> I3["OpenAPI 3.1 REST (soulbook serve)"]
  DB --> I4["Zero-Touch Auto-Recall Hooks"]
  I1 & I2 & I3 & I4 --> A["Claude Code · Cursor · Codex · Antigravity · Coopanion"]
```

---

## 30-Second Setup

### Option 1: Hand This Repo to Your AI Agent
Paste this repository URL into **Claude Code, Cursor, Codex, or Antigravity** and say:
> *"Follow `INSTALL_FOR_AI.md` to install, configure, and verify SoulBook for me."*

### Option 2: Run 2 Commands Yourself (Node.js >= 22.5.0)
```bash
git clone <repo-url> SoulBook && cd SoulBook
node bin/soulbook.mjs setup --dir ~/.soulbook --preset assistant
node bin/soulbook.mjs doctor --dir ~/.soulbook
```
*(Optional: run `npm link` inside `SoulBook/` to expose `soulbook` and `soulbook-mcp` globally.)*

---

## Killer Workflows

### 1. Rescue Your Existing ChatGPT / Claude / WeChat Memory
```bash
# Zero extra API keys: output clean chunks for your host AI to distill
node bin/soulbook.mjs import ./conversations.json --mode plan --json
cat distilled.json | node bin/soulbook.mjs ingest --stdin --dir ~/.soulbook --json

# Or distill automatically with any OpenAI-compatible key (DEEPSEEK_API_KEY / OPENAI_API_KEY)
node bin/soulbook.mjs import ./conversations.json --mode ai --dir ~/.soulbook --json
```

### 2. Daily Memory CRUD + Conflict Superseding + Dream Forgetting
```bash
# Write & supersede outdated preferences cleanly
node bin/soulbook.mjs write --chapter 02-prefs --title "Drinks" \
  --fact "Quit coffee, now drinks unsweetened oolong tea" \
  --replaces "coffee" --dir ~/.soulbook --json

# Recall (works for both literal & paraphrased queries)
node bin/soulbook.mjs route "all-nighter drink recommendation" --dir ~/.soulbook

# Inspect & surgically forget any wrong memory
node bin/soulbook.mjs list --dir ~/.soulbook
node bin/soulbook.mjs forget <entry_id> --dir ~/.soulbook

# Periodically merge duplicates & archive stale unreferenced L1 noise
node bin/soulbook.mjs dream --decay-days 45 --dir ~/.soulbook
```

### 3. Opt-In Hybrid Vector Search (Default: Zero Dependencies)
Out of the box, SoulBook needs **nothing**—built-in FTS5 + bilingual concept bridging handles everyday queries in milliseconds.  
Want deep arbitrary-domain semantic search too? Point it at **local Ollama** or any **OpenAI-compatible `/v1/embeddings` API**—vectors are stored right inside the **same `soulbook.db`** with Reciprocal Rank Fusion (RRF) and automatic graceful fallback if offline:

```bash
# Example with local Ollama (100% private & free)
export OLLAMA_EMBED_MODEL=nomic-embed-text
node bin/soulbook.mjs embed --dir ~/.soulbook
node bin/soulbook.mjs route "what is my pet's name?" --dir ~/.soulbook --hybrid
```

### 4. Pluggable Persona Presets + Safe Rollback
```bash
# Switch between assistant (default), engineer, or companion (or add custom traits)
node bin/soulbook.mjs preset engineer --dir ~/.soulbook
node bin/soulbook.mjs tune --set humor=+5,concise=+3 --reason "more playful" --dir ~/.soulbook
node bin/soulbook.mjs rollback --dir ~/.soulbook   # instant undo
```

### 5. Zero-Touch Auto-Recall Hooks + MCP + OpenAPI 3.1
- **Auto-Recall Hooks** (`hooks/session-start.mjs` & `hooks/prompt-recall.mjs`): Automatically inject the ~68-char frozen prefix on session start, output **0 tokens** on casual chat, and inject relevant memories automatically when needed.
- **MCP Server**: `node /abs/path/to/SoulBook/bin/soulbook-mcp.mjs --dir ~/.soulbook` (4 tools covering lookup/list/write/forget/tune/preset/dream/rollback/learn/import).
- **OpenAPI 3.1 Local HTTP Server**: `node bin/soulbook.mjs serve --dir ~/.soulbook --port 3847 --token secret` (`GET /v1/openapi.json`, `GET /v1/health`, `POST /v1/route`, `POST /v1/embed`, `DELETE /v1/entries/{id}`, etc.).
- **Coopanion Adapter**: Ready-to-use Cortico World API 6 adapter in [`adapters/coopanion`](adapters/coopanion/package.json).

---

## Real Reproducible Benchmark (`npm run bench`)

Workload: **10,000 distinct seeded memories · 200 turns (70% casual / 30% targeted) · 20 mid-session writes.**  
Single portable `soulbook.db` size for 10,000 distinct entries: **11.6 MB**.

| Metric | Naive Dump-All | **SoulBook (SQLite+FTS5)** |
| :--- | ---: | ---: |
| Frozen L0 prefix size | 584,446 chars | **68 chars** |
| Mid-session prefix mutations | 20 | **0** |
| KV-cache preservation rate | 90.0% | **100.0%** |
| Casual-chat zero-SQL skip rate | 0.0% | **100.0%** |
| Avg casual gate latency | — | **0.005 ms** |
| Avg FTS5 lookup @ 10,000 distinct rows | — | **23.7 ms** |
| p99 FTS5 lookup @ 10,000 distinct rows | — | **27.9 ms** |
| Targeted recall hit rate | — | **100.0%** |
| Uncached prompt token savings | — | **99.69%** |

Reproduce everything locally in seconds:
```bash
npm test    # 14 end-to-end & torture tests (SQLite+FTS5, paraphrased recall, hybrid vectors + offline fallback, presets, CRUD forget, dream, importer, CLI, REST, full MCP E2E, setup/doctor/hooks, 3-process concurrency, Coopanion adapter)
npm run bench
```

---

## License
MIT
