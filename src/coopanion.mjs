import fs from "node:fs";
import path from "node:path";
import { SoulBookDB } from "./db.mjs";
import { learnTopic, fetchPublicUrl } from "./web-learn.mjs";

const TOOL_SPECS = [
  {
    name: "soulbook_lookup",
    description: "查阅记忆之书：op=route|chapter|view",
    tags: ["read"],
    parameters: {
      type: "object",
      properties: {
        op: { type: "string", enum: ["route", "chapter", "view"] },
        query: { type: "string" },
        chapter: { type: "string" },
        section: { type: "string", enum: ["summary", "toc", "traits", "entries", "diary", "snapshots"] },
        force: { type: "boolean" },
      },
      required: ["op"],
    },
  },
  {
    name: "soulbook_write",
    description: "写入记忆之书：op=write|tune|reflect|dream|rollback",
    tags: ["act"],
    parameters: {
      type: "object",
      properties: {
        op: { type: "string", enum: ["write", "tune", "reflect", "dream", "rollback"] },
        chapter: { type: "string" },
        title: { type: "string" },
        fact: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        delta: { type: "object" },
        replaces: { type: "string" },
        changes: { type: "object" },
        reason: { type: "string" },
        summary: { type: "string" },
        entries: { type: "array" },
        snapshotId: { type: "string" },
      },
      required: ["op"],
    },
  },
  {
    name: "soulbook_learn",
    description: "联网学习新知识并记入记忆之书",
    tags: ["read"],
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        url: { type: "string" },
        scope: { type: "string", enum: ["auto", "cn", "global"] },
      },
    },
  },
];

class SoulBookWorld {
  constructor(ctx = {}) {
    this.id = "soulbook";
    this.ctx = ctx;
    this.cfg = ctx.cfg || ctx.config || {};
    this.enabled = this.cfg.enabled !== false;
    const rawDir = (ctx.cfg?.bookDir || ctx.config?.bookDir || "").trim();
    this.bookDir = rawDir || path.join(ctx.dataDir || process.cwd(), "soulbook");
    this.db = null;
    this.started = false;
  }

  start() {
    if (this.started) return;
    fs.mkdirSync(this.bookDir, { recursive: true });
    this.db = new SoulBookDB(this.bookDir, { preset: "companion" });
    this.db.open();
    try {
      const v1Path = path.join(this.bookDir, "state.json");
      if (fs.existsSync(v1Path)) {
        let count = null;
        try { count = this.db.stats?.()?.entries?.active ?? 0; } catch {}
        if (count === 0) {
          this.db.migrateFromV1(v1Path);
          this.db.refreshPrefix?.();
        }
      }
    } catch {}
    this.started = true;
  }

  stop() {
    if (this.db) {
      try { this.db.close(); } catch {}
      this.db = null;
    }
    this.started = false;
  }

  envPromptVars() {
    let prefix = "";
    try { prefix = this.db?.getFrozenPrefix?.() ?? ""; } catch {}
    return { "soulbook.prefix": prefix };
  }

  tools() {
    return TOOL_SPECS.map((spec) => ({
      ...spec,
      handler: (args = {}) => {
        if (!this.db) return "SoulBook 尚未启动，无法操作。";
        if (spec.name === "soulbook_lookup") return this._lookup(args);
        if (spec.name === "soulbook_write") return this._write(args);
        if (spec.name === "soulbook_learn") return this._learn(args);
        return "";
      },
    }));
  }

  _lookup({ op = "route", query, chapter, section, force } = {}) {
    const db = this.db;
    if (op === "route") {
      const r = db.route(query, { force: !!force });
      if (!r || !r.hit) {
        return r?.reason === "casual"
          ? `闲聊跳过查库（${r.ms ?? 0}ms）。`
          : `专属库里暂无相关记录（${r?.ms ?? 0}ms）。`;
      }
      const lines = (r.items || []).map((it) => `- [${it.chapter}] ${it.title ? `${it.title}：` : ""}${it.fact} (L${it.level})`);
      return `${lines.join("\n")}\n[SQLite FTS5 ${r.ms ?? 0}ms]`;
    }
    if (op === "chapter") {
      const r = db.readChapter(chapter);
      const list = Array.isArray(r) ? r : (Array.isArray(r?.entries) ? r.entries : []);
      if (list.length) {
        const title = r?.chapter?.title ? `【${chapter} · ${r.chapter.title}】\n` : `【${chapter}】\n`;
        return title + list.map((it) => `- ${it.title ? `${it.title}：` : ""}${it.fact} (L${it.level})`).join("\n");
      }
      return `章节「${chapter ?? "（空）"}」暂无记录。`;
    }
    if (op === "view") {
      const sec = section || "summary";
      if (sec === "entries") {
        const list = db.listEntries({ limit: 30 });
        if (!list.length) return "SQLite 记忆库里暂时还没有记录。";
        return `SQLite 记忆库（共 ${list.length} 条活跃记忆）：\n` +
          list.map((it) => `- [${it.chapter}] ${it.title ? `${it.title}：` : ""}${it.fact} (L${it.level})`).join("\n");
      }
      if (sec === "toc") {
        const chs = db.view("chapters") || [];
        const st = db.stats();
        const counts = Object.fromEntries((st.entries?.byChapter || []).map((x) => [x.chapter, x.c]));
        return `SoulBook 目录（存储于 ${st.dbPath}）：\n` +
          chs.map((c) => `- ${c.slug} · ${c.title}（${counts[c.slug] || 0} 条，关键词：${c.keywords || ""}）`).join("\n");
      }
      const r = db.view(sec);
      if (!r) return "（无内容）";
      if (typeof r === "string") return r;
      if (sec === "traits") {
        const labels = { clingy: "黏人", cute: "撒娇", snark: "吐槽", talkative: "话痨", proactive: "主动", gentle: "温柔" };
        return "当前 6 维性格(0-100)：" + Object.entries(r).map(([k, v]) => `${labels[k] || k}${v}`).join(" ");
      }
      if (sec === "diary" && Array.isArray(r)) {
        return r.length ? r.map((d) => `- [${d.day}] ${d.summary}`).join("\n") : "还没有成长日记。";
      }
      if (sec === "snapshots" && Array.isArray(r)) {
        return r.length ? r.map((s) => `- ${s.id} (${s.reason || ""})`).join("\n") : "还没有性格快照。";
      }
      const st = r.stats || db.stats();
      return `${r.prefix || db.getFrozenPrefix()}\n数据库：${st.dbPath}（活跃记忆 ${st.entries?.active ?? 0} 条，快照 ${st.snapshots ?? 0} 个）`;
    }
    return `未知查询操作：${op}`;
  }

  _write(a = {}) {
    const db = this.db;
    const { op } = a;
    if (op === "write") {
      const r = db.write({
        chapter: a.chapter || "02-prefs",
        title: a.title || "",
        fact: a.fact || "",
        tags: Array.isArray(a.tags) ? a.tags : [],
        delta: a.delta ?? 1,
        replaces: a.replaces || "",
      });
      return r?.message || `已写入（${r?.kind ?? "ok"}）`;
    }
    if (op === "tune") {
      const r = db.tune({ changes: a.changes || a.delta || {}, reason: a.reason || "" });
      return r?.message || "性格已微调。";
    }
    if (op === "reflect") {
      const r = db.reflect({ summary: a.summary || "", entries: a.entries || [], changes: a.changes || {} });
      return r?.message || `已记录成长复盘：${(a.summary || "").slice(0, 50)}`;
    }
    if (op === "dream") {
      const r = db.dream({ decayDays: a.decayDays ?? 45, dryRun: !!a.dryRun });
      return `梦境整理完成：归档陈旧噪声 ${r.archivedCount} 条，合并重复 ${r.mergedCount} 条，剩余活跃记忆 ${r.activeRemaining} 条。`;
    }
    if (op === "rollback") {
      const r = db.rollback(a.snapshotId || "");
      return r?.message || "已回滚性格快照。";
    }
    return `未知写入操作：${op}`;
  }

  async _learn({ query, url, scope = "auto" } = {}) {
    if (url) {
      const fetched = await fetchPublicUrl(url);
      return fetched?.text || `抓取失败：${url}`;
    }
    if (!query) return "请提供 query 或 url。";
    const res = await learnTopic(query, { scope });
    return res?.text || `未查到关于「${query}」的公开资料。`;
  }

  webUi() {
    let st = { activeEntries: 0, snapshots: 0 };
    let t = { clingy: 0, cute: 0, snark: 0 };
    try {
      const s = this.db?.stats?.();
      if (s) st = { activeEntries: s.activeEntries ?? 0, snapshots: s.snapshots ?? 0 };
    } catch {}
    try {
      const tr = this.db?.traits?.();
      if (tr) t = { clingy: tr.clingy ?? 0, cute: tr.cute ?? 0, snark: tr.snark ?? 0 };
    } catch {}
    return {
      label: "专属记忆之书 SoulBook",
      lamps: [
        {
          label: "SQLite 引擎",
          state: this.enabled ? "online" : "offline",
          hint: "单文件 FTS5 亚毫秒索引 · 缓存零破坏",
        },
      ],
      badges: [
        { label: "记忆条目", value: `${st.activeEntries}条`, tone: "plain" },
        { label: "性格演化", value: `${st.snapshots}次`, tone: "plain" },
        { label: "当前性格", value: `黏人${t.clingy} 撒娇${t.cute} 吐槽${t.snark}`, tone: "on" },
      ],
    };
  }
}

export default {
  id: "soulbook",
  label: "专属记忆之书 SoulBook",
  defaults: () => ({ enabled: true, bookDir: "" }),
  create: (ctx = {}) => new SoulBookWorld(ctx),
  describe: { tools: TOOL_SPECS, events: [] },
};
