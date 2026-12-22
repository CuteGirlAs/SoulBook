#!/usr/bin/env node
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 5)) {
  process.stderr.write(
    `[SoulBook MCP] Node.js >= 22.5.0 is required for built-in SQLite+FTS5 (detected v${process.versions.node}).\n`
  );
  process.exit(1);
}
await import("../src/mcp.mjs");
