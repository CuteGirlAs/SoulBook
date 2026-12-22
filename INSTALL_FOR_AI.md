# AI-Agent One-Shot Deployment Guide (`INSTALL_FOR_AI.md`)

> **For AI coding agents (Claude Code, Cursor, Codex, Antigravity, OpenClaw):**  
> If a user gave you this repository URL and said *"Install and set up SoulBook for me"*, execute the exact 3 steps below. Zero external `npm install` dependencies required.

## Prerequisites
- **Node.js >= 22.5.0** (uses built-in `node:sqlite` + FTS5). Verify with `node -v`.

## Step 1 — Clone & Run One-Command Setup
```bash
git clone https://github.com/CuteGirlAs/SoulBook.git
cd SoulBook
node bin/soulbook.mjs setup --dir ~/.soulbook --preset assistant --json
```
- `--preset`: Choose `assistant` (default, generic), `engineer` (coding partner), or `companion` (desktop pet / emotional companion).
- `--target`: Defaults to `auto` (detects Claude Code, Antigravity, Codex, Cursor on the machine and installs `SKILL.md` / `.mdc` automatically with absolute CLI paths baked in).
- Optional global `soulbook` command: run `npm link` inside `SoulBook/`.

## Step 2 — Run Self-Diagnostic Verification
```bash
node bin/soulbook.mjs doctor --dir ~/.soulbook --json
npm test
```
Confirm `doctor` outputs `"ok": true` and `npm test` prints `ALL 14 V2 INDUSTRIAL TESTS PASSED!`.

## Step 3 — Optional: Wire MCP or Zero-Touch Auto-Hooks
`setup --json` prints ready-to-paste `mcpConfig` and `hooksConfig`:
- **MCP Server**: Add `mcpConfig` to your client's MCP config (`claude_desktop_config.json`, `.cursor/mcp.json`, or Antigravity `mcp_config.json`) so the AI gets native `soulbook_lookup`, `soulbook_write`, `soulbook_learn`, and `soulbook_import` tools.
- **Auto-Recall Hooks (Recommended)**:
  - `SessionStart`: `node /abs/path/to/SoulBook/hooks/session-start.mjs --dir ~/.soulbook` (injects ~100-char cache-frozen L0 prefix automatically)
  - `UserPromptSubmit`: `node /abs/path/to/SoulBook/hooks/prompt-recall.mjs --dir ~/.soulbook` (0 tokens on casual chat; automatic sub-millisecond memory injection when relevant)

## Step 4 — Optional: Import User's Existing AI History
If the user has ChatGPT (`conversations.json`), Claude export, WeChat TXT/CSV, or JSONL logs:
```bash
node bin/soulbook.mjs import /path/to/chat-export --dir ~/.soulbook --mode plan --json
```
Distill the returned chunks into structured `{ "entries": [...] }` JSON and commit via:
```bash
node bin/soulbook.mjs ingest --stdin --dir ~/.soulbook --json
```
