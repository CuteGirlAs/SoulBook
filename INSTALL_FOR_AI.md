# AI-Agent One-Shot Deployment Guide (`INSTALL_FOR_AI.md`)

> **For AI coding agents (Claude Code, Cursor, Codex, Antigravity, OpenClaw):**  
> If a user gave you this repository URL and said *"Install and set up SoulBook for me"*, execute the exact 3 steps below. Zero external `npm install` dependencies required.

## Prerequisites
- **Node.js >= 22.5.0** (uses built-in `node:sqlite` + FTS5). Verify with `node -v`.

## Before Running Setup (Respect User Preferences)
Before executing `setup`, honor (or briefly confirm if unspecified) the user's preferences:
- **Which AI client(s) to wire**: Pass `--target <client>` (e.g., `claude`, `cursor`, `codex`, `antigravity`, or comma-separated `claude,cursor`) if the user only wants specific tool(s) wired, or `--target auto` to wire all detected mainstream clients on the machine.
- **Database directory**: Default is `~/.soulbook`, or any custom path via `--dir <path>` (e.g., `D:\MySoulBook` or a cloud-synced folder).
- **Persona preset**: `assistant` (default generic), `engineer` (coding partner), or `companion` (desktop pet).

## Step 1 — Clone & Run One-Command Setup (Auto-wires Skills + Auto-Recall Hooks)
```bash
git clone https://github.com/CuteGirlAs/SoulBook.git
cd SoulBook
node bin/soulbook.mjs setup --dir ~/.soulbook --preset assistant --target auto --json
```
- By default, `setup` installs **both `SKILL.md` / `alwaysApply` rules AND `SessionStart` / `UserPromptSubmit` auto-recall hooks** so the AI never forgets to consult SoulBook. Pass `--no-hooks` only if the user explicitly asks to disable hooks.
- **Seamless DB Migration**: If the user later moves `soulbook.db` to a new folder, simply re-run `node bin/soulbook.mjs setup --dir <new-path>` — all skills & hooks update in-place with zero duplicates.
- **Clean Uninstall**: Run `node bin/soulbook.mjs uninstall [--target <client>|all]` to cleanly remove all SoulBook skills & hooks while preserving unrelated settings and `soulbook.db`.
- Optional global `soulbook` command: run `npm link` inside `SoulBook/`.

## Step 2 — Run Self-Diagnostic Verification
```bash
node bin/soulbook.mjs doctor --dir ~/.soulbook --json
npm test
```
Confirm `doctor` outputs `"ok": true` and `npm test` prints `ALL 20 V2.1 INDUSTRIAL & SECURITY TESTS PASSED!`.

## Step 3 — Wire Native MCP Tools (Recommended)
`setup --json` prints a ready-to-paste `mcpConfig`. Merge it into the client's MCP config (`claude_desktop_config.json`, `.cursor/mcp.json`, or Antigravity `mcp_config.json`) so the AI also gets native `soulbook_lookup`, `soulbook_write`, `soulbook_learn`, and `soulbook_import` tools.

## Step 4 — Optional: Import User's Existing AI History
If the user has ChatGPT (`conversations.json`), Claude export, WeChat TXT/CSV, or JSONL logs:
```bash
node bin/soulbook.mjs import /path/to/chat-export --dir ~/.soulbook --mode plan --json
```
Distill the returned chunks into structured `{ "entries": [...] }` JSON and commit via:
```bash
node bin/soulbook.mjs ingest --stdin --dir ~/.soulbook --json
```
