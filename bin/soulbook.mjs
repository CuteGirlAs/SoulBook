#!/usr/bin/env node
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 5)) {
  process.stderr.write(
    `[SoulBook] Node.js >= 22.5.0 is required for built-in zero-dependency SQLite+FTS5 (detected v${process.versions.node}).\n` +
      `Upgrade from https://nodejs.org/ (or \`nvm install 22 && nvm use 22\`) and re-run.\n`
  );
  process.exit(1);
}
await import("../src/cli.mjs");
