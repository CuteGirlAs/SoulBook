import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { SoulBookDB, PERSONA_PRESETS } from "./db.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function buildInstalledSkillMd({ repoRoot, bookDir, cursorMdc = false }) {
  const cliPath = path.join(repoRoot, "bin", "soulbook.mjs").replace(/\\/g, "/");
  const normalizedDir = path.resolve(bookDir).replace(/\\/g, "/");
  const templatePath = path.join(repoRoot, "SKILL.md");
  let base = fs.existsSync(templatePath) ? fs.readFileSync(templatePath, "utf8") : "";
  if (cursorMdc) {
    // Strip SKILL.md frontmatter and prepend Cursor alwaysApply frontmatter
    base = base.replace(/^---[\s\S]*?---\s*/, "");
    base = [
      "---",
      "description: SoulBook persistent memory & evolving personality engine (always active)",
      "alwaysApply: true",
      "---",
      "",
      base,
    ].join("\n");
  }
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

function wireClaudeHooks(settingsPath, sessionCmd, recallCmd) {
  let obj = {};
  if (fs.existsSync(settingsPath)) {
    const raw = fs.readFileSync(settingsPath, "utf8");
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      const backupPath = `${settingsPath}.corrupt.${Date.now()}.bak`;
      fs.copyFileSync(settingsPath, backupPath);
      const e = new Error(
        `Refused to overwrite corrupt Claude settings JSON at ${settingsPath} (backed up to ${backupPath}): ${err?.message || err}`
      );
      e.backupPath = backupPath;
      throw e;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      const backupPath = `${settingsPath}.corrupt.${Date.now()}.bak`;
      fs.copyFileSync(settingsPath, backupPath);
      const e = new Error(
        `Refused to overwrite non-object Claude settings JSON at ${settingsPath} (backed up to ${backupPath})`
      );
      e.backupPath = backupPath;
      throw e;
    }
    obj = parsed;
  }
  if (!obj.hooks || typeof obj.hooks !== "object") obj.hooks = {};

  const ensureEventHook = (eventName, cmd, marker) => {
    const arr = Array.isArray(obj.hooks[eventName]) ? obj.hooks[eventName] : [];
    let updated = false;
    for (const group of arr) {
      if (!Array.isArray(group?.hooks)) continue;
      for (const h of group.hooks) {
        if (String(h?.command || "").includes(marker)) {
          h.command = cmd;
          updated = true;
        }
      }
    }
    if (!updated) {
      arr.push({
        matcher: "",
        hooks: [{ type: "command", command: cmd }],
      });
    }
    obj.hooks[eventName] = arr;
  };

  ensureEventHook("SessionStart", sessionCmd, "hooks/session-start.mjs");
  ensureEventHook("UserPromptSubmit", recallCmd, "hooks/prompt-recall.mjs");

  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify(obj, null, 2) + "\n", "utf8");
}

function wireAntigravityHooks(pluginDir, sessionCmd, recallCmd) {
  fs.mkdirSync(pluginDir, { recursive: true });
  const hooksJson = {
    "soulbook-auto-recall": {
      SessionStart: [{ type: "command", command: `${sessionCmd} --format antigravity`, timeout: 5 }],
      PreInvocation: [{ type: "command", command: `${recallCmd} --format antigravity`, timeout: 5 }],
    },
  };
  const pluginJson = {
    name: "soulbook",
    displayName: "SoulBook Memory Engine",
    version: "2.1.0",
    description: "Automatic session prefix, sub-millisecond memory recall & capture hints backed by portable soulbook.db.",
  };
  fs.writeFileSync(path.join(pluginDir, "hooks.json"), JSON.stringify(hooksJson, null, 2) + "\n", "utf8");
  fs.writeFileSync(path.join(pluginDir, "plugin.json"), JSON.stringify(pluginJson, null, 2) + "\n", "utf8");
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

function unwireClaudeHooks(settingsPath) {
  if (!fs.existsSync(settingsPath)) return false;
  let obj;
  try {
    obj = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  } catch {
    return false;
  }
  if (!obj || typeof obj !== "object" || !obj.hooks || typeof obj.hooks !== "object") {
    return false;
  }
  let changed = false;
  const markers = ["hooks/session-start.mjs", "hooks/prompt-recall.mjs"];
  for (const eventName of ["SessionStart", "UserPromptSubmit"]) {
    if (!Array.isArray(obj.hooks[eventName])) continue;
    const nextGroups = [];
    for (const group of obj.hooks[eventName]) {
      if (!Array.isArray(group?.hooks)) {
        nextGroups.push(group);
        continue;
      }
      const filtered = group.hooks.filter(
        (h) => !markers.some((m) => String(h?.command || "").includes(m))
      );
      if (filtered.length !== group.hooks.length) changed = true;
      if (filtered.length > 0) {
        nextGroups.push({ ...group, hooks: filtered });
      }
    }
    if (nextGroups.length > 0) obj.hooks[eventName] = nextGroups;
    else {
      delete obj.hooks[eventName];
      changed = true;
    }
  }
  if (Object.keys(obj.hooks).length === 0) delete obj.hooks;
  if (changed) {
    fs.writeFileSync(settingsPath, JSON.stringify(obj, null, 2) + "\n", "utf8");
  }
  return changed;
}

function removeFileAndEmptyParent(filePath, stopDirName) {
  if (!fs.existsSync(filePath)) return false;
  fs.rmSync(filePath, { force: true });
  const parent = path.dirname(filePath);
  if (path.basename(parent) === stopDirName) {
    try {
      if (fs.readdirSync(parent).length === 0) fs.rmdirSync(parent);
    } catch {
      /* ignore */
    }
  }
  return true;
}

export function runUninstall({
  target = "all",
  dryRun = false,
  homeDir = os.homedir(),
} = {}) {
  const allTargets = getClientTargets(homeDir);
  const selectedKeys = [];
  if (target === "all" || target === "auto") {
    selectedKeys.push(...Object.keys(allTargets));
  } else {
    for (const part of String(target).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
      if (!allTargets[part]) {
        throw new Error(`Unknown target "${part}". Available: all, auto, ${Object.keys(allTargets).join(", ")}`);
      }
      selectedKeys.push(part);
    }
  }

  const removed = [];
  for (const key of selectedKeys) {
    const t = allTargets[key];
    if (fs.existsSync(t.skillFile)) {
      if (!dryRun) removeFileAndEmptyParent(t.skillFile, "soulbook");
      removed.push({ client: key, kind: "skill", path: t.skillFile, dryRun });
    }
    if (key === "claude") {
      const settingsFile = path.join(homeDir, ".claude", "settings.json");
      if (fs.existsSync(settingsFile)) {
        if (dryRun) {
          const raw = fs.readFileSync(settingsFile, "utf8");
          if (raw.includes("hooks/session-start.mjs") || raw.includes("hooks/prompt-recall.mjs")) {
            removed.push({ client: key, kind: "hooks", path: settingsFile, dryRun });
          }
        } else if (unwireClaudeHooks(settingsFile)) {
          removed.push({ client: key, kind: "hooks", path: settingsFile, dryRun });
        }
      }
    } else if (key === "antigravity") {
      const pluginDir = path.join(homeDir, ".gemini", "config", "plugins", "soulbook");
      if (fs.existsSync(pluginDir)) {
        if (!dryRun) fs.rmSync(pluginDir, { recursive: true, force: true });
        removed.push({ client: key, kind: "hooks", path: pluginDir, dryRun });
      }
    }
  }

  return {
    ok: true,
    dryRun,
    removed,
    note: "User database files (soulbook.db) are never deleted by uninstall.",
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
  installHooks = true,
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

  const mcpEntry = path.join(REPO_ROOT, "bin", "soulbook-mcp.mjs");
  const sessionHook = path.join(REPO_ROOT, "hooks", "session-start.mjs").replace(/\\/g, "/");
  const recallHook = path.join(REPO_ROOT, "hooks", "prompt-recall.mjs").replace(/\\/g, "/");
  const normDir = bookDir.replace(/\\/g, "/");
  const sessionCmd = `node "${sessionHook}" --dir "${normDir}"`;
  const recallCmd = `node "${recallHook}" --dir "${normDir}"`;

  const installed = [];
  const hooksInstalled = [];
  for (const key of selectedKeys) {
    const t = allTargets[key];
    const skillContent = buildInstalledSkillMd({
      repoRoot: REPO_ROOT,
      bookDir,
      cursorMdc: key === "cursor",
    });
    if (!dryRun) {
      fs.mkdirSync(path.dirname(t.skillFile), { recursive: true });
      fs.writeFileSync(t.skillFile, skillContent, "utf8");
    }
    installed.push({ client: key, name: t.name, skillFile: t.skillFile, dryRun });

    if (installHooks) {
      if (key === "claude") {
        const settingsFile = path.join(homeDir, ".claude", "settings.json");
        if (!dryRun) wireClaudeHooks(settingsFile, sessionCmd, recallCmd);
        hooksInstalled.push({ client: key, name: t.name, file: settingsFile, dryRun });
      } else if (key === "antigravity") {
        const pluginDir = path.join(homeDir, ".gemini", "config", "plugins", "soulbook");
        if (!dryRun) wireAntigravityHooks(pluginDir, sessionCmd, recallCmd);
        hooksInstalled.push({ client: key, name: t.name, file: path.join(pluginDir, "hooks.json"), dryRun });
      } else if (key === "cursor") {
        hooksInstalled.push({ client: key, name: t.name, file: `${t.skillFile} (alwaysApply: true)`, dryRun });
      }
    }
  }

  const mcpConfig = {
    mcpServers: {
      soulbook: {
        command: "node",
        args: [mcpEntry, "--dir", bookDir],
      },
    },
  };

  const hooksConfig = {
    claude: {
      SessionStart: sessionCmd,
      UserPromptSubmit: recallCmd,
    },
    antigravity: {
      SessionStart: `${sessionCmd} --format antigravity`,
      PreInvocation: `${recallCmd} --format antigravity`,
    },
  };

  const doctor = dryRun ? null : runDoctor({ dir: bookDir, homeDir });

  return {
    ok: doctor ? doctor.ok : true,
    dryRun,
    bookDir,
    db: dbInfo,
    installed,
    hooksInstalled,
    mcpConfig,
    hooksConfig,
    doctor,
  };
}
