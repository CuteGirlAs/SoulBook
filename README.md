<div align="center">

<img src="assets/banner.svg" alt="SoulBook — One Portable File for Every AI's Memory" width="100%" />

<br />

[![CI](https://github.com/CuteGirlAs/SoulBook/actions/workflows/ci.yml/badge.svg)](https://github.com/CuteGirlAs/SoulBook/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522.5.0-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-0ea5e9?style=flat-square)](package.json)
[![MCP](https://img.shields.io/badge/MCP-2024--11--05-8b5cf6?style=flat-square)](src/mcp.mjs)
[![OpenAPI](https://img.shields.io/badge/OpenAPI-3.1-ec4899?style=flat-square)](openapi.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-f59e0b?style=flat-square)](LICENSE)

<h3>Own your AI's memory &amp; evolving personality in ONE portable file (<code>soulbook.db</code>).</h3>

<p>
  Import your ChatGPT, Claude, or WeChat history in 30 seconds. Plug into <b>Claude Code</b>, <b>Cursor</b>, <b>Codex</b>, <b>Antigravity</b>, or any AI companion — <b>zero external dependencies, zero Docker, frozen L0 prefix for prompt-cache friendliness.</b>
</p>

<p>
  <b>English</b> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="INSTALL_FOR_AI.md">AI 30s Auto-Install</a> ·
  <a href="SPEC.md">Open Spec</a> ·
  <a href="openapi.json">OpenAPI 3.1</a>
</p>

</div>

---

## The 10-Second "Aha!" Moment

```text
[AI App A — e.g. Claude Code / Desktop Companion]
You: "I quit coffee—only drinking unsweetened oolong tea now."
  └─► soulbook.db updated atomically (supersedes old "iced Americano" entry, 0 cache mutation)

[AI App B — e.g. Cursor / Antigravity sharing the same soulbook.db]
You: "Pulling an all-nighter, what drink should I grab to stay awake?"   # zero overlapping keywords!
  └─► SoulBook Auto-Recall (1.8 ms):
      ✓ [02-prefs] Quit coffee, now drinks unsweetened oolong tea (previously iced Americano).
```

> Copy **one `soulbook.db` file** to a new laptop or a new AI client, and your AI already knows you.

---

## Why SoulBook?

| Capability | Plain Markdown Files | Heavy Vector Stacks (Mem0 / Zep) | **SoulBook** |
| :--- | :--- | :--- | :--- |
| **Dependencies & Setup** | None | Docker / Qdrant / Cloud APIs | **0 external deps** (Node 22.5+ built-in SQLite+FTS5) |
| **Portability** | Scattered `.md` files | DB migration / vendor lock-in | **Single `soulbook.db` file** (copy & go) |
| **Prompt Prefix Stability** | Breaks on every edit | Varies | **Frozen ~68-char L0 prefix** (0 observed mid-session mutations) |
| **Casual Chat Overhead** | Scans/injects anyway | Embedding API call + latency | **Zero-SQL in-process gate** (`~0.005 ms` in-process `route()`, 0 injected tokens) |
| **Paraphrased Recall** | Literal grep only | Requires embedding infra | **Built-in bilingual concept bridge + opt-in Ollama/OpenAI Hybrid Vectors** |
| **Bring Existing History** | Manual copy-paste | Custom scripts | **Built-in ChatGPT / Claude / WeChat / JSONL / TXT importer** |
| **Personality Evolution** | Static prompt | None | **Pluggable presets (`assistant`/`engineer`/`companion`) + `±8` guardrails + rollback** |
| **Zero-Touch Auto-Recall** | Hope AI remembers | SDK wiring | **Drop-in `SessionStart` & `UserPromptSubmit` hooks** |

---

## Architecture

```mermaid
flowchart LR
  H["ChatGPT · Claude · WeChat · TXT"] -->|"soulbook import"| DB[("soulbook.db\nSQLite WAL + FTS5 + Optional Float32 Vectors")]
  W["Zero-Key Web Learn\n(Domestic + Global)"] -->|"soulbook learn"| DB
  DB -->|"In-Process Casual Gate\n+ FTS5 / Concept / Hybrid RRF"| I1["UNIX --json CLI & SKILL.md"]
  DB --> I2["MCP Server (soulbook-mcp)"]
  DB --> I3["OpenAPI 3.1 REST (soulbook serve)"]
  DB --> I4["Zero-Touch Auto-Recall Hooks"]
  I1 & I2 & I3 & I4 --> A["Claude Code · Cursor · Codex · Antigravity · Coopanion"]
```

---

## 30-Second Quick Start

> **Prerequisite:** Node.js `>= 22.5.0` (uses built-in `node:sqlite` + FTS5 — no `npm install` needed).

### Option A — Hand This Repo to Any AI Agent (Zero Effort)
Paste this URL into **Claude Code, Cursor, Codex, or Antigravity** and say:
> *"Follow `INSTALL_FOR_AI.md` in `https://github.com/CuteGirlAs/SoulBook` to install, configure, and verify SoulBook for me."*

### Option B — Try in 3 Seconds or Install Locally
```bash
git clone https://github.com/CuteGirlAs/SoulBook.git
cd SoulBook
node bin/soulbook.mjs demo                               # 3-second zero-setup showcase (temp DB)
node bin/soulbook.mjs setup --dir ~/.soulbook --preset assistant
node bin/soulbook.mjs doctor --dir ~/.soulbook
```
*(Optional: run `npm link` inside `SoulBook/` to expose `soulbook` and `soulbook-mcp` globally.)*

---

## Core Workflows

### 1. Rescue Your Existing ChatGPT / Claude / WeChat Memory
```bash
# Zero extra API keys: output clean chunks for your host AI to distill & pipe back
node bin/soulbook.mjs import ./conversations.json --mode plan --json
cat distilled.json | node bin/soulbook.mjs ingest --stdin --dir ~/.soulbook --json

# Or distill automatically via any OpenAI-compatible API (DEEPSEEK_API_KEY / OPENAI_API_KEY)
node bin/soulbook.mjs import ./conversations.json --mode ai --dir ~/.soulbook --json
```

### 2. Full Memory CRUD, Conflict Override & Dream Forgetting
```bash
# Write & supersede outdated preferences cleanly
node bin/soulbook.mjs write --chapter 02-prefs --title "Drinks" \
  --fact "Quit coffee, now drinks unsweetened oolong tea" \
  --replaces "coffee" --dir ~/.soulbook --json

# Recall (works for both literal & paraphrased queries)
node bin/soulbook.mjs route "all-nighter drink recommendation" --dir ~/.soulbook

# Inspect & forget any wrong memory (default: archive; --hard: row delete; --purge: overwrite + VACUUM + WAL checkpoint)
node bin/soulbook.mjs list --dir ~/.soulbook
node bin/soulbook.mjs forget <entry_id> --dir ~/.soulbook
node bin/soulbook.mjs forget <entry_id> --purge --dir ~/.soulbook

# Periodically merge duplicates & archive stale unreferenced L1 noise
node bin/soulbook.mjs dream --decay-days 45 --dir ~/.soulbook
```

### 3. Opt-In Hybrid Vector Search (Default: 0 Dependencies)
Out of the box, SoulBook needs **nothing**—built-in FTS5 + bilingual concept bridging handles everyday queries in milliseconds with zero network calls.  
Want arbitrary-domain zero-keyword-overlap semantic search too? Point it at **local Ollama** or any **OpenAI-compatible `/v1/embeddings` API**—vectors are stored inside the **same `soulbook.db`** with Reciprocal Rank Fusion (RRF) and automatic graceful fallback if offline:

```bash
# Example with local Ollama (100% private & free)
export OLLAMA_EMBED_MODEL=nomic-embed-text
node bin/soulbook.mjs embed --dir ~/.soulbook
node bin/soulbook.mjs route "what is my pet's name?" --dir ~/.soulbook --hybrid
```

### 4. Pluggable Persona Presets + Guardrails + Rollback
```bash
# Switch between assistant (default), engineer, or companion (or add custom traits)
node bin/soulbook.mjs preset engineer --dir ~/.soulbook
node bin/soulbook.mjs tune --set humor=+5,concise=+3 --reason "more playful" --dir ~/.soulbook
node bin/soulbook.mjs rollback --dir ~/.soulbook
```

### 5. Three Industrial Standard Interfaces + Auto-Hooks
- **Auto-Recall Hooks**: [`hooks/session-start.mjs`](hooks/session-start.mjs) (injects ~68-char frozen L0 prefix once) & [`hooks/prompt-recall.mjs`](hooks/prompt-recall.mjs) (0 tokens on casual chat; automatic sub-ms recall when relevant).
- **MCP Server**: `node /abs/path/to/SoulBook/bin/soulbook-mcp.mjs --dir ~/.soulbook` (4 tools covering `route/list/chapter/view/prefix`, `write/forget/tune/preset/reflect/dream/rollback`, `learn`, `import`).
- **OpenAPI 3.1 REST Server**: `node bin/soulbook.mjs serve --dir ~/.soulbook --port 3847 --token secret` (`GET /v1/openapi.json`, `GET /v1/health`, `POST /v1/route`, `POST /v1/embed`, `DELETE /v1/entries/{id}`, etc.).
- **Ecosystem Adapter**: Ready-to-use Coopanion (Cortico World API 6) adapter in [`adapters/coopanion`](adapters/coopanion/package.json).

<details>
<summary><b>Click to expand: Full CLI Command Reference</b></summary>

```bash
soulbook demo                                   # 3-second zero-setup interactive showcase
soulbook setup [--dir <path>] [--preset assistant|engineer|companion] [--target auto|claude|cursor|codex|antigravity|all] [--no-hooks]
soulbook uninstall [--target all|claude|cursor|codex|antigravity] [--dry-run]
soulbook doctor [--dir <path>] [--json]
soulbook init [--dir <path>] [--preset assistant|engineer|companion]
soulbook preset [assistant|engineer|companion]
soulbook prefix [--refresh] [--json]
soulbook route "<query>" [--top 3] [--force] [--hybrid] [--json]
soulbook embed [--force] [--json]
soulbook write --chapter <ch> --fact "<text>" [--title "..."] [--tags "a,b"] [--replaces "<id-or-keyword>"] [--delta 1] [--json]
soulbook list [--chapter <ch>] [--level 1|2|3] [--limit 50] [--json]
soulbook forget <id> [--hard|--purge] [--json]
soulbook tune --set humor=+5,concise=+3 [--allow-custom] [--reason "..."] [--json]
soulbook rollback [snapshotId] [--json]
soulbook dream [--decay-days 45] [--dry-run] [--json]
soulbook import <file-or-dir> [--format auto|chatgpt|claude|wechat|jsonl|text] [--mode ai|plan|heuristic] [--allow-custom] [--dry-run] [--json]
soulbook ingest --stdin [--allow-custom] [--json]
soulbook learn "<query>" [--scope auto|cn|global] [--json]
soulbook export [--format json|md] [--out <file>]
soulbook mcp [--dir <path>]
soulbook serve [--port 3847] [--host 127.0.0.1] [--token <secret>]   # Bearer auth mandatory (auto-generated on loopback if omitted)
```

</details>

---

## Reproducible In-Process Microbenchmark (`npm run bench`)

Workload: **10,000 distinct seeded memories · 200 turns (70% casual / 30% targeted) · 20 mid-session writes.**  
Single portable `soulbook.db` size for 10,000 distinct entries: **11.6 MB**.  
*(Note: timings measure in-process `SoulBookDB` calls excluding CLI/hook process startup; prefix stability and character reduction are computed from observed string lengths, not provider KV-cache billing telemetry.)*

| Metric | Naive Dump-All | **SoulBook (SQLite+FTS5)** |
| :--- | ---: | ---: |
| Frozen L0 prefix size | 584,446 chars | **68 chars** |
| Observed mid-session L0 prefix mutations | 20 | **0** |
| In-process L0 prefix stability rate (observed) | 90.0% | **100.0%** |
| Casual-chat zero-SQL skip rate (in-process) | 0.0% | **100.0%** |
| Avg in-process `route()` casual gate latency | — | **~0.005 ms** |
| Avg in-process FTS5 lookup @ 10,000 distinct rows | — | **~23.7 ms** |
| p99 in-process FTS5 lookup @ 10,000 distinct rows | — | **~27.9 ms** |
| Targeted recall hit rate | — | **100.0%** |
| Formula-estimated uncached prompt char reduction | — | **~99.69%** |

Verify on **any** Windows / macOS / Linux machine in seconds:
```bash
npm test       # full automated regression, security & concurrency test suite
npm run bench  # 10,000-row in-process microbenchmark
```

---

## License
[MIT](LICENSE)
