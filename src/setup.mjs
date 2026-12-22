import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { SoulBookDB, PERSONA_PRESETS } from "./db.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function buildInstalledSkillMd({ repoRoot, bookDir }) {
  const cliPath = path.join(repoRoot, "bin", "soulbook.mjs").replace(/\\/g, "/");
  const normalizedDir = path.resolve(bookDir).replace(/\\/g, "/");
  const templatePath = path.join(repoRoot, "SKILL.md");
  let base = fs.existsSync(templatePath) ? fs.readFileSync(templatePath, "utf8") : "";
  const localBlock = [
    "",
    "## Local Installation (Auto-configured by `soulbook setup`)",
    "",
    `- **CLI command**: \`node "${cliPath}"\``,
    `- **Default database directory**: \`${normalizedDir}\``,
    `- **Quick recall**: \`node "${cliPath}" route "<query>" --dir "${normalizedDir}" --json\``,
    `- **Quick write**: \`node "${cliPath}" write --chapter 02-prefs --fact "<fact>" --dir "${normalizedDir}" --json\``,
    `- **Quick learn**: \`node "${cliPath}" learn "<topic>" --dir "${normalizedDir}"\``,
    "",
  ].join("\n");
  return base.trimEnd() + "\n" + localBlock;
}

function getClientTargets(homeDir) {
  return {
    claude: {
      name: "Claude Code",
      detectDir: path.join(homeDir, ".claude"),
      skillFile: path.join(homeDir, ".claude", "skills", "soulbook", "SKILL.md"),
    },
    antigravity: {
      name: "Antigravity",
      detectDir: path.join(homeDir, ".gemini", "config"),
      skillFile: path.join(homeDir, ".gemini", "config", "skills", "soulbook", "SKILL.md"),
    },
    codex: {
      name: "Codex",
      detectDir: path.join(homeDir, ".codex"),
      skillFile: path.join(homeDir, ".codex", "skills", "soulbook", "SKILL.md"),
    },
    cursor: {
      name: "Cursor",
      detectDir: path.join(homeDir, ".cursor"),
      skillFile: path.join(homeDir, ".cursor", "rules", "soulbook.mdc"),
    },
  };
}

export function runDoctor({ dir, homeDir = os.homedir() } = {}) {
  const checks = [];
  const [major, minor] = process.versions.node.split(".").map(Number);
  const nodeOk = major > 22 || (major === 22 && minor >= 5);
  checks.push({
    id: "node_version",
    ok: nodeOk,
    detail: `Node.js v${process.versions.node} (requires >=22.5.0)`,
  });

  const bookDir = path.resolve(dir || process.env.SOULBOOK_DIR || path.join(homeDir, ".soulbook"));
  let dbStats = null;
  let prefixLen = 0;
  let quickCheck = "skipped";
  let recallOk = false;

  try {
    const db = new SoulBookDB(bookDir);
    const qc = db.db.prepare("PRAGMA quick_check").get();
    quickCheck = qc?.quick_check ?? Object.values(qc || {})[0] ?? "ok";
    dbStats = db.stats();
    const prefix = db.getFrozenPrefix();
    prefixLen = prefix.length;
    const casual = db.route("哈哈");
    recallOk = casual.hit === false && casual.reason === "casual";
    db.close();
    checks.push({
      id: "sqlite_fts5_db",
      ok: quickCheck === "ok",
      detail: `${dbStats.dbPath} (${dbStats.dbBytes} bytes, ${dbStats.entries.active} active entries, preset=${dbStats.preset}, integrity=${quickCheck})`,
    });
    checks.push({
      id: "frozen_prefix",
      ok: prefixLen > 0 && prefixLen <= 300,
      detail: `${prefixLen} chars (cache-safe <=300)`,
    });
    checks.push({
      id: "casual_gate",
      ok: recallOk,
      detail: recallOk ? "zero-SQL casual gate operational" : "casual gate unexpected result",
    });
  } catch (err) {
    checks.push({
      id: "sqlite_fts5_db",
      ok: false,
      detail: String(err?.message ?? err),
    });
  }

  const targets = getClientTargets(homeDir);
  const clients = {};
  for (const [key, t] of Object.entries(targets)) {
    clients[key] = {
      name: t.name,
      detected: fs.existsSync(t.detectDir),
      skillInstalled: fs.existsSync(t.skillFile),
      skillFile: t.skillFile,
    };
  }
  const installedCount = Object.values(clients).filter((c) => c.skillInstalled).length;
  checks.push({
    id: "ai_clients",
    ok: true,
    detail: `${installedCount} client skill(s) wired (${Object.entries(clients)
      .filter(([, c]) => c.detected || c.skillInstalled)
      .map(([k, c]) => `${k}:${c.skillInstalled ? "installed" : "detected"}`)
      .join(", ") || "none detected yet"})`,
  });

  const allOk = checks.every((c) => c.ok);
  return {
    ok: allOk,
    bookDir,
    repoRoot: REPO_ROOT,
    checks,
    clients,
    stats: dbStats,
  };
}

export function runSetup({
  dir,
  target = "auto",
  preset = "",
  dryRun = false,
  homeDir = os.homedir(),
} = {}) {
  const bookDir = path.resolve(dir || process.env.SOULBOOK_DIR || path.join(homeDir, ".soulbook"));
  if (preset && !PERSONA_PRESETS[preset]) {
    throw new Error(`Unknown preset "${preset}". Available: ${Object.keys(PERSONA_PRESETS).join(", ")}`);
  }

  let dbInfo = null;
  if (!dryRun) {
    const db = new SoulBookDB(bookDir, { preset: preset || undefined });
    if (preset && db.getPreset() !== preset) {
      db.applyPreset(preset, { reason: "setup" });
    }
    dbInfo = { preset: db.getPreset(), dbPath: db.dbPath, activeEntries: db.stats().entries.active };
    db.close();
  } else {
    dbInfo = { preset: preset || "assistant", dbPath: path.join(bookDir, "soulbook.db"), dryRun: true };
  }

  const allTargets = getClientTargets(homeDir);
  const selectedKeys = [];
  if (target === "all") {
    selectedKeys.push(...Object.keys(allTargets));
  } else if (target === "auto") {
    for (const [k, t] of Object.entries(allTargets)) {
      if (fs.existsSync(t.detectDir)) selectedKeys.push(k);
    }
  } else {
    for (const part of String(target).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
      if (!allTargets[part]) {
        throw new Error(`Unknown target "${part}". Available: auto, all, ${Object.keys(allTargets).join(", ")}`);
      }
      selectedKeys.push(part);
    }
  }

  const skillContent = buildInstalledSkillMd({ repoRoot: REPO_ROOT, bookDir });
  const installed = [];
  for (const key of selectedKeys) {
    const t = allTargets[key];
    if (!dryRun) {
      fs.mkdirSync(path.dirname(t.skillFile), { recursive: true });
      fs.writeFileSync(t.skillFile, skillContent, "utf8");
    }
    installed.push({ client: key, name: t.name, skillFile: t.skillFile, dryRun });
  }

  const mcpEntry = path.join(REPO_ROOT, "bin", "soulbook-mcp.mjs");
  const sessionHook = path.join(REPO_ROOT, "hooks", "session-start.mjs");
  const recallHook = path.join(REPO_ROOT, "hooks", "prompt-recall.mjs");

  const mcpConfig = {
    mcpServers: {
      soulbook: {
        command: "node",
        args: [mcpEntry, "--dir", bookDir],
      },
    },
  };

  const hooksConfig = {
    SessionStart: `node "${sessionHook}" --dir "${bookDir}"`,
    UserPromptSubmit: `node "${recallHook}" --dir "${bookDir}"`,
  };

  const doctor = dryRun ? null : runDoctor({ dir: bookDir, homeDir });

  return {
    ok: doctor ? doctor.ok : true,
    dryRun,
    bookDir,
    db: dbInfo,
    installed,
    mcpConfig,
    hooksConfig,
    doctor,
  };
}
