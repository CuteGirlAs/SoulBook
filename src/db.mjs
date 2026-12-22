import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import fs from "node:fs";
import { performance } from "node:perf_hooks";
import crypto from "node:crypto";
import {
  resolveEmbedConfig,
  embedTexts,
  packVector,
  unpackVector,
  dotSimilarity,
} from "./embedder.mjs";

export const PERSONA_PRESETS = Object.freeze({
  assistant: {
    label: "Personal Assistant (Default)",
    traits: { concise: 70, proactive: 60, warmth: 55, directness: 75, humor: 45, rigor: 75 },
    labels: { concise: "简洁", proactive: "主动", warmth: "温度", directness: "直率", humor: "幽默", rigor: "严谨" },
  },
  engineer: {
    label: "Engineering Partner",
    traits: { concise: 82, rigor: 88, directness: 85, proactive: 65, humor: 35, warmth: 40 },
    labels: { concise: "简洁", rigor: "严谨", directness: "直率", proactive: "主动", humor: "幽默", warmth: "温度" },
  },
  companion: {
    label: "AI Companion / Desktop Pet",
    traits: { clingy: 62, cute: 65, snark: 45, talkative: 42, proactive: 68, gentle: 66 },
    labels: { clingy: "黏人", cute: "撒娇", snark: "吐槽", talkative: "话痨", proactive: "主动", gentle: "温柔" },
  },
});

export const DEFAULT_TRAITS = Object.freeze({ ...PERSONA_PRESETS.assistant.traits });

export const TRAIT_LABELS = Object.freeze({
  ...PERSONA_PRESETS.assistant.labels,
  ...PERSONA_PRESETS.engineer.labels,
  ...PERSONA_PRESETS.companion.labels,
});

export const DEFAULT_CHAPTERS = Object.freeze([
  { slug: "01-people", title: "重要的人", keywords: "人,朋友,家人,重要,people" },
  { slug: "02-prefs", title: "喜好偏好", keywords: "喜欢,偏好,喜好,prefs" },
  { slug: "03-memes", title: "专属梗与回忆", keywords: "梗,回忆,记忆,memes" },
  { slug: "04-knowledge", title: "知识库", keywords: "知识,学习,信息,knowledge" }
]);

const CONCEPT_GROUPS = Object.freeze([
  ["c_drink", /(喝|饮料|饮品|提神|解渴|口渴|茶|咖啡|乌龙|美式|拿铁|奶茶|可乐|果汁|酒|drink|coffee|tea|beverage|caffeine|latte|espresso)/i],
  ["c_food", /(吃|饭|菜|食物|美食|零食|口味|甜|辣|酸|外卖|餐厅|夜宵|早饭|午饭|晚饭|火锅|冰淇淋|香菜|food|eat|meal|snack|spicy|sweet)/i],
  ["c_diet", /(忌口|过敏|戒了|戒掉|不喝|不吃|讨厌吃|讨厌喝|喝|吃|饮料|饮品|茶|咖啡|饮食|allergy|diet|avoid|quit)/i],
  ["c_sleep", /(睡|熬夜|失眠|通宵|早起|起床|作息|困|累|午休|深夜|凌晨|sleep|night|tired|schedule|insomnia|bedtime)/i],
  ["c_people", /(谁|朋友|家人|父母|爸爸|妈妈|对象|女友|男友|老婆|老公|同事|老板|同学|群|微信|抖音|联系|称呼|名字|friend|family|partner|contact|name|coworker)/i],
  ["c_style", /(说话|语气|风格|人设|性格|回复|长短|客服|啰嗦|毒舌|傲娇|温柔|黏人|粘人|主动|撒娇|吐槽|话痨|活人感|短句|聊天|style|tone|persona|concise|brief|humor)/i],
  ["c_dev", /(代码|编程|开发|项目|框架|语言|电脑|显卡|系统|硬盘|部署|终端|环境|脚本|仓库|code|dev|programming|project|stack|gpu|windows|mac|linux|git|node|python|rust|vue|react)/i],
  ["c_media", /(电影|片子|剧|动漫|番|歌|音乐|游戏|小说|看书|视频|刷|直播|悬疑|推理|movie|film|music|song|game|anime|watch|play)/i],
  ["c_ai", /(协议|模型|接口|插件|技能|记忆|向量|检索|数据库|知识库|智能体|ai|llm|agent|mcp|api|rag|sqlite|skill|plugin|wiki|prompt|token)/i],
  ["c_health", /(病|药|锻炼|健身|运动|跑步|减肥|头疼|胃|体检|健康|health|workout|gym|exercise|run|medicine)/i],
  ["c_schedule", /(提醒|日程|计划|待办|会议|任务|闹钟|deadline|todo|remind|meeting|calendar|task)/i],
  ["c_pet", /(猫|狗|宠物|主子|遛狗|猫粮|狗粮|吸猫|养猫|养狗|pet|cat|dog|puppy|kitten)/i],
  ["c_travel", /(旅行|旅游|出差|航班|机票|酒店|度假|去玩|景点|city|travel|trip|flight|hotel|vacation)/i],
  ["c_finance", /(钱|预算|消费|理财|股票|基金|工资|薪资|价格|省钱|买车|买房|money|budget|finance|price|salary|invest)/i],
  ["c_work", /(工作|上班|公司|职业|岗位|面试|简历|跳槽|行业|加班|团队|work|job|career|company|office|interview|resume)/i],
  ["c_learning", /(学习|课程|外语|英语|日语|考试|考研|考证|读书|笔记|study|learn|course|exam|book|language)/i],
]);

export function expandConcepts(text) {
  const s = String(text || "");
  if (!s) return [];
  const out = [];
  for (const [tag, re] of CONCEPT_GROUPS) {
    if (re.test(s)) out.push(tag);
  }
  return out;
}

const CJK_RANGE = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;

function emitCjkBigrams(run, out) {
  if (run.length === 1) {
    out.add(run);
    return;
  }
  for (let i = 0; i < run.length - 1; i++) {
    out.add(run.slice(i, i + 2));
  }
}

export function tokenize(text) {
  const out = new Set();
  const s = String(text || "").toLowerCase();
  const asciiRe = /[a-z0-9]+/g;
  let m;
  while ((m = asciiRe.exec(s))) {
    if (m[0].length >= 2) out.add(m[0]);
  }
  let run = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (CJK_RANGE.test(c)) {
      run += c;
    } else if (run) {
      emitCjkBigrams(run, out);
      run = "";
    }
  }
  if (run) emitCjkBigrams(run, out);
  return Array.from(out);
}

function buildFtsQuery(tokens) {
  if (!tokens || !tokens.length) return "";
  return tokens.map((t) => `"${String(t).replace(/"/g, '""')}"`).join(" OR ");
}

function safeParseJson(s, fallback) {
  try {
    return JSON.parse(s);
  } catch {
    return fallback;
  }
}

const CASUAL_ASCII_RE =
  /^(hi+|hey+|hello+|yo+|ok+|okay+|yeah?|yep|nope?|lol|lmao|haha+|hehe+|hmm+|uh+|um+|oh+|aha+|thanks?|thx|ty|np|bye+|cya|sup)(\s+(there|morning|afternoon|evening|night|day|guy|dude|man))?$/i;
const CASUAL_ZH_FILLER_RE = /^[嗯啊哦喔噢哈嘿呵额呃唔~～!！?？.。,、；;]+$/u;
const CASUAL_ZH_GREETING_RE =
  /^(你好|您好|早安|早上好|上午好|中午好|下午好|晚上好|晚安|再见|拜拜|在吗|吃了吗|好困|好累|抱抱|笑死|哈哈|哈哈哈|谢谢|谢啦|好的|好吧|好嘞|行吧|是的|对吧|嗯嗯|哦哦|嘿嘿|嗯|啊|哦|哈|嘿)[!！?？.。,、\s]*$/u;

export class SoulBookDB {
  constructor(targetPath, options = {}) {
    if (!targetPath) throw new Error("SoulBookDB: targetPath is required");
    this.options = options;
    const isFile = /\.(db|sqlite3?)$/i.test(targetPath);
    this.dbPath = isFile ? targetPath : path.join(targetPath, "soulbook.db");
    this.bookDir = path.dirname(this.dbPath);
    fs.mkdirSync(this.bookDir, { recursive: true });
    this.db = null;
    this._frozenPrefix = "";
    this._opened = false;
    this._txDepth = 0;
    this._spCounter = 0;
    this.open();
  }

  _withTransaction(fn) {
    if (this._txDepth === 0) {
      this.db.exec("BEGIN IMMEDIATE");
      this._txDepth++;
      try {
        const result = fn();
        this.db.exec("COMMIT");
        return result;
      } catch (err) {
        try { this.db.exec("ROLLBACK"); } catch {}
        throw err;
      } finally {
        this._txDepth--;
      }
    }
    const sp = `sb_sp_${++this._spCounter}`;
    this.db.exec(`SAVEPOINT ${sp}`);
    this._txDepth++;
    try {
      const result = fn();
      this.db.exec(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (err) {
      try { this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`); } catch {}
      try { this.db.exec(`RELEASE SAVEPOINT ${sp}`); } catch {}
      throw err;
    } finally {
      this._txDepth--;
    }
  }

  open() {
    if (this._opened) return this;
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA temp_store = MEMORY;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this._initSchema();
    this._seedDefaults();
    this._ensureConceptIndex();
    this._frozenPrefix = this._buildPrefix();
    this._opened = true;
    return this;
  }

  _initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT
      );
      CREATE TABLE IF NOT EXISTS chapters (
        slug TEXT PRIMARY KEY,
        title TEXT,
        keywords TEXT,
        updated_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS entries (
        id TEXT PRIMARY KEY,
        chapter TEXT NOT NULL,
        title TEXT NOT NULL,
        fact TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        tokens TEXT NOT NULL,
        hits INTEGER NOT NULL DEFAULT 1,
        level INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'active',
        superseded_by TEXT,
        source TEXT DEFAULT 'manual',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_hit_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_entries_status_chapter ON entries(status, chapter);
      CREATE INDEX IF NOT EXISTS idx_entries_status_level_updated ON entries(status, level, updated_at);
      CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(
        id UNINDEXED,
        title,
        fact,
        tags,
        tokens,
        tokenize="unicode61"
      );
      CREATE TABLE IF NOT EXISTS traits (
        key TEXT PRIMARY KEY,
        value INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS snapshots (
        id TEXT PRIMARY KEY,
        at INTEGER NOT NULL,
        reason TEXT,
        traits_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS diary (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        day TEXT NOT NULL,
        summary TEXT NOT NULL,
        changes_json TEXT
      );
      CREATE TABLE IF NOT EXISTS embeddings (
        entry_id TEXT PRIMARY KEY,
        model TEXT NOT NULL,
        dim INTEGER NOT NULL,
        vec BLOB NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS learn_queue (
        id TEXT PRIMARY KEY,
        topic TEXT NOT NULL,
        topic_norm TEXT NOT NULL,
        reason TEXT DEFAULT '',
        scope TEXT DEFAULT 'auto',
        category TEXT DEFAULT 'tech',
        priority INTEGER NOT NULL DEFAULT 5,
        status TEXT NOT NULL DEFAULT 'pending',
        entry_id TEXT DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        done_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_learn_queue_status_prio ON learn_queue(status, priority DESC, created_at ASC);
      CREATE TABLE IF NOT EXISTS learn_history (
        id TEXT PRIMARY KEY,
        day TEXT NOT NULL,
        topic TEXT NOT NULL,
        topic_norm TEXT NOT NULL,
        trigger TEXT NOT NULL DEFAULT 'chat',
        category TEXT DEFAULT 'tech',
        sources_json TEXT NOT NULL DEFAULT '[]',
        chapter TEXT DEFAULT '',
        title TEXT DEFAULT '',
        summary TEXT DEFAULT '',
        url TEXT DEFAULT '',
        entry_id TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'learned',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_learn_history_day_created ON learn_history(day, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_learn_history_norm ON learn_history(topic_norm, created_at DESC);
      CREATE TABLE IF NOT EXISTS wiki_docs (
        slug TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        title_norm TEXT NOT NULL,
        summary TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        sources_json TEXT NOT NULL DEFAULT '[]',
        entry_id TEXT DEFAULT '',
        file_path TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        chars INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_wiki_docs_updated ON wiki_docs(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_wiki_docs_entry ON wiki_docs(entry_id);
    `);
  }

  _seedDefaults() {
    const now = Date.now();
    const chCount = this.db.prepare("SELECT COUNT(*) AS c FROM chapters").get().c;
    if (chCount === 0) {
      const ins = this.db.prepare(
        "INSERT INTO chapters(slug, title, keywords, updated_at) VALUES (?, ?, ?, ?)"
      );
      for (const c of DEFAULT_CHAPTERS) ins.run(c.slug, c.title, c.keywords, now);
    }
    const tCount = this.db.prepare("SELECT COUNT(*) AS c FROM traits").get().c;
    if (tCount === 0) {
      const presetName =
        this.options?.preset && PERSONA_PRESETS[this.options.preset]
          ? this.options.preset
          : "assistant";
      const presetTraits = PERSONA_PRESETS[presetName].traits;
      const ins = this.db.prepare(
        "INSERT INTO traits(key, value, updated_at) VALUES (?, ?, ?)"
      );
      for (const [k, v] of Object.entries(presetTraits)) ins.run(k, v, now);
      this.db
        .prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('persona_preset', ?)")
        .run(presetName);
    }
  }

  _ensureConceptIndex() {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'concept_idx_v2'").get();
    if (row?.value === "1") return;
    const rows = this.db
      .prepare("SELECT id, title, fact, tags_json, tokens FROM entries WHERE status = 'active'")
      .all();
    if (rows.length > 0) {
      this.db.exec("BEGIN");
      try {
        const upd = this.db.prepare("UPDATE entries SET tokens = ? WHERE id = ?");
        for (const r of rows) {
          const tags = safeParseJson(r.tags_json, []);
          const concepts = expandConcepts(`${r.title} ${r.fact} ${tags.join(" ")}`);
          if (!concepts.length) continue;
          const existing = new Set(String(r.tokens || "").split(/\s+/).filter(Boolean));
          let changed = false;
          for (const c of concepts) {
            if (!existing.has(c)) {
              existing.add(c);
              changed = true;
            }
          }
          if (!changed) continue;
          const nextTokens = Array.from(existing).join(" ");
          upd.run(nextTokens, r.id);
          this._deleteFromFts(r.id);
          this._insertIntoFts(r.id, r.title, r.fact, tags, nextTokens);
        }
        this.db.exec("COMMIT");
      } catch (e) {
        try { this.db.exec("ROLLBACK"); } catch {}
        throw e;
      }
    }
    this.db
      .prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('concept_idx_v2', '1')")
      .run();
  }

  getFrozenPrefix() {
    return this._frozenPrefix;
  }

  refreshPrefix() {
    this._frozenPrefix = this._buildPrefix();
    return this._frozenPrefix;
  }

  _buildPrefix() {
    const traitRows = this.db.prepare("SELECT key, value FROM traits ORDER BY rowid ASC").all();
    const line1 = traitRows
      .map((r) => `${TRAIT_LABELS[r.key] || r.key}${r.value}`)
      .join("·");

    const chCounts = this.db
      .prepare("SELECT chapter, COUNT(*) AS c FROM entries WHERE status='active' GROUP BY chapter")
      .all();
    const cMap = {};
    for (const r of chCounts) cMap[r.chapter] = r.c;
    const chapters = this.db.prepare("SELECT slug, title FROM chapters ORDER BY slug").all();
    const line2 = chapters.map((c) => `${c.title}(${cMap[c.slug] || 0})`).join("·");

    const top = this.db
      .prepare(
        "SELECT title, fact FROM entries WHERE status='active' AND level=3 ORDER BY hits DESC, updated_at DESC LIMIT 3"
      )
      .all();
    const line3 = top.map((t) => (t.title || t.fact).slice(0, 30)).join("；");

    let prefix = [line1, line2, line3].filter(Boolean).join("\n");
    if (prefix.length > 260) prefix = prefix.slice(0, 257) + "...";
    return prefix;
  }

  _isCasual(query) {
    const q = String(query || "").trim();
    if (!q) return true;
    if (q.length > 8) return false;
    if (!/[\u3400-\u9fff\uf900-\ufaffa-zA-Z0-9]/.test(q)) return true;
    const normalized = q.replace(/[!?.,。！？，~～\s]+/g, " ").trim();
    if (!normalized) return true;
    if (CASUAL_ASCII_RE.test(normalized)) return true;
    if (CASUAL_ZH_FILLER_RE.test(normalized)) return true;
    if (CASUAL_ZH_GREETING_RE.test(q)) return true;
    return false;
  }

  route(query, { topK = 3, force = false, maxChars = 480 } = {}) {
    const t0 = performance.now();
    const q = String(query || "").trim();
    if (!q) {
      return { hit: false, reason: "empty", ms: performance.now() - t0, items: [] };
    }
    if (!force && this._isCasual(q)) {
      return { hit: false, reason: "casual", ms: performance.now() - t0, items: [] };
    }

    const tokens = tokenize(q);
    if (!tokens.length) {
      return { hit: false, reason: "no-tokens", ms: performance.now() - t0, items: [] };
    }

    const ftsQ = buildFtsQuery(tokens);
    let exactRows = [];
    try {
      const stmt = this.db.prepare(`
        SELECT e.id, e.chapter, e.title, e.fact, e.tags_json, e.level, e.hits, e.updated_at,
               bm25(entries_fts) AS bm
        FROM entries_fts
        JOIN entries e ON e.id = entries_fts.id
        WHERE entries_fts MATCH ? AND e.status = 'active'
        ORDER BY bm ASC
        LIMIT 25
      `);
      exactRows = stmt.all(ftsQ);
    } catch {
      exactRows = [];
    }

    if (exactRows.length === 0 && q.length <= 4) {
      try {
        const like = `%${q.replace(/[%_]/g, "")}%`;
        const likeStmt = this.db.prepare(`
          SELECT id, chapter, title, fact, tags_json, level, hits, updated_at,
                 -1.0 AS bm
          FROM entries
          WHERE status = 'active' AND (title LIKE ? OR fact LIKE ?)
          ORDER BY hits DESC, updated_at DESC
          LIMIT 25
        `);
        exactRows = likeStmt.all(like, like);
      } catch {
        exactRows = [];
      }
    }

    const rowMap = new Map();
    for (const r of exactRows) {
      rowMap.set(r.id, { ...r, _weight: 1.0, _matchType: "exact" });
    }

    // Pass 2: Bilingual concept-bridge recall for paraphrased queries (>=4 chars to avoid 2-3 char casual over-firing)
    if (rowMap.size < topK && (force || q.length >= 4)) {
      const concepts = expandConcepts(q);
      if (concepts.length > 0) {
        const conceptQ = buildFtsQuery(concepts);
        try {
          const cStmt = this.db.prepare(`
            SELECT e.id, e.chapter, e.title, e.fact, e.tags_json, e.level, e.hits, e.updated_at,
                   bm25(entries_fts) AS bm
            FROM entries_fts
            JOIN entries e ON e.id = entries_fts.id
            WHERE entries_fts MATCH ? AND e.status = 'active'
            ORDER BY bm ASC
            LIMIT 15
          `);
          const cRows = cStmt.all(conceptQ);
          for (const r of cRows) {
            if (!rowMap.has(r.id)) {
              rowMap.set(r.id, { ...r, _weight: 0.55, _matchType: "concept" });
            }
          }
        } catch {
          /* ignore concept query errors */
        }
      }
    }

    const rows = Array.from(rowMap.values());
    const now = Date.now();
    const ranked = rows
      .map((r) => {
        const bmScore = Math.max(0.2, -Number(r.bm || 0));
        const levelBoost = 1 + (Math.max(1, r.level) - 1) * 0.15;
        const ageDays = Math.max(0, (now - (r.updated_at || now)) / 86400000);
        const recencyBoost = 1 + 0.2 * Math.exp(-ageDays / 30);
        const score = bmScore * levelBoost * recencyBoost * (r._weight ?? 1.0);
        return {
          id: r.id,
          chapter: r.chapter,
          title: r.title,
          fact: r.fact,
          level: r.level,
          hits: r.hits,
          tags: safeParseJson(r.tags_json, []),
          matchType: r._matchType || "exact",
          score
        };
      })
      .sort((a, b) => b.score - a.score);

    let items = ranked;
    if (!force && items.length > 0) {
      const top = items[0].score;
      items = items.filter((x) => x.score > 0 && x.score >= top * 0.15);
    }
    items = items.slice(0, topK);

    let totalChars = 0;
    const capped = [];
    for (const it of items) {
      const len = (it.fact || "").length + (it.title || "").length;
      if (totalChars + len > maxChars && capped.length > 0) break;
      totalChars += len;
      capped.push(it);
    }
    items = capped;

    if (items.length > 0) {
      try {
        const upd = this.db.prepare("UPDATE entries SET last_hit_at = ? WHERE id = ?");
        for (const it of items) upd.run(now, it.id);
      } catch {
        /* ignore */
      }
    }

    return {
      hit: items.length > 0,
      reason: items.length > 0 ? "matched" : "no-match",
      ms: performance.now() - t0,
      items
    };
  }

  // ---------- FTS helpers ----------
  _insertIntoFts(id, title, fact, tags, tokensStr) {
    this.db
      .prepare("INSERT INTO entries_fts(id, title, fact, tags, tokens) VALUES (?, ?, ?, ?, ?)")
      .run(id, title || "", fact || "", (tags || []).join(" "), tokensStr || "");
  }

  _deleteFromFts(id) {
    this.db.prepare("DELETE FROM entries_fts WHERE id = ?").run(id);
    try {
      this.db.prepare("DELETE FROM embeddings WHERE entry_id = ?").run(id);
    } catch {
      /* ignore if embeddings table missing */
    }
  }

  // ---------- Optional Hybrid Vector Search ----------
  async embedEntry(id, embedOpts = {}) {
    const entry = this._getEntry(id);
    if (!entry || entry.status !== "active") {
      return { ok: false, id, message: "active entry not found" };
    }
    const text = `${entry.title ? entry.title + ": " : ""}${entry.fact}${entry.tags?.length ? " " + entry.tags.join(" ") : ""}`;
    const { model, vectors } = await embedTexts([text], embedOpts);
    const vec = vectors[0];
    const now = Date.now();
    this.db
      .prepare(
        "INSERT OR REPLACE INTO embeddings(entry_id, model, dim, vec, updated_at) VALUES (?, ?, ?, ?, ?)"
      )
      .run(id, model, vec.length, packVector(vec), now);
    return { ok: true, id, model, dim: vec.length };
  }

  async reindexEmbeddings({ force = false, batchSize = 16, embedOpts = {} } = {}) {
    const cfg = resolveEmbedConfig(embedOpts);
    if (!cfg) {
      return {
        ok: false,
        indexed: 0,
        skipped: 0,
        message: "Embedding provider not configured (set SOULBOOK_EMBED_URL or OLLAMA_EMBED_MODEL)",
      };
    }
    const sql = force
      ? "SELECT id, title, fact, tags_json FROM entries WHERE status = 'active'"
      : `SELECT e.id, e.title, e.fact, e.tags_json
         FROM entries e
         LEFT JOIN embeddings v ON v.entry_id = e.id AND v.model = ?
         WHERE e.status = 'active' AND v.entry_id IS NULL`;
    const rows = force ? this.db.prepare(sql).all() : this.db.prepare(sql).all(cfg.model);
    if (rows.length === 0) {
      return { ok: true, model: cfg.model, indexed: 0, totalActive: this.stats().entries.active };
    }
    let indexed = 0;
    const now = Date.now();
    const stmt = this.db.prepare(
      "INSERT OR REPLACE INTO embeddings(entry_id, model, dim, vec, updated_at) VALUES (?, ?, ?, ?, ?)"
    );
    for (let i = 0; i < rows.length; i += batchSize) {
      const slice = rows.slice(i, i + batchSize);
      const texts = slice.map((r) => {
        const tags = safeParseJson(r.tags_json, []);
        return `${r.title ? r.title + ": " : ""}${r.fact}${tags.length ? " " + tags.join(" ") : ""}`;
      });
      const { model, vectors } = await embedTexts(texts, embedOpts);
      this.db.exec("BEGIN");
      try {
        for (let j = 0; j < slice.length; j++) {
          const v = vectors[j];
          stmt.run(slice[j].id, model, v.length, packVector(v), now);
          indexed++;
        }
        this.db.exec("COMMIT");
      } catch (e) {
        try { this.db.exec("ROLLBACK"); } catch {}
        throw e;
      }
    }
    return { ok: true, model: cfg.model, indexed, totalActive: this.stats().entries.active };
  }

  async routeHybrid(query, { topK = 3, force = false, maxChars = 480, minSim = 0.35, embedOpts = {} } = {}) {
    const t0 = performance.now();
    const q = String(query || "").trim();
    if (!q) return { hit: false, reason: "empty", ms: performance.now() - t0, items: [] };
    if (!force && this._isCasual(q)) {
      return { hit: false, reason: "casual", ms: performance.now() - t0, items: [] };
    }

    const lex = this.route(q, { topK: Math.max(topK, 6), force, maxChars: maxChars * 2 });
    const cfg = resolveEmbedConfig(embedOpts);
    if (!cfg) {
      return {
        ...lex,
        items: lex.items.slice(0, topK),
        hybrid: false,
      };
    }

    const embRows = this.db
      .prepare(
        `SELECT v.entry_id, v.vec, e.id, e.chapter, e.title, e.fact, e.tags_json, e.level, e.hits, e.updated_at
         FROM embeddings v
         JOIN entries e ON e.id = v.entry_id
         WHERE e.status = 'active'`
      )
      .all();

    if (embRows.length === 0) {
      return {
        ...lex,
        items: lex.items.slice(0, topK),
        hybrid: false,
        hybridNote: "no embeddings indexed yet (run `soulbook embed`)",
      };
    }

    let qVec;
    try {
      const res = await embedTexts([q], embedOpts);
      qVec = res.vectors[0];
    } catch (err) {
      // Graceful degradation: never fail recall if embedding provider is offline
      return {
        ...lex,
        items: lex.items.slice(0, topK),
        hybrid: false,
        fallbackReason: String(err?.message ?? err),
      };
    }

    const vecScored = [];
    for (const r of embRows) {
      const v = unpackVector(r.vec);
      if (!v || v.length !== qVec.length) continue;
      const sim = dotSimilarity(qVec, v);
      if (sim >= minSim || force) {
        vecScored.push({
          id: r.id,
          chapter: r.chapter,
          title: r.title,
          fact: r.fact,
          level: r.level,
          hits: r.hits,
          tags: safeParseJson(r.tags_json, []),
          sim,
        });
      }
    }
    vecScored.sort((a, b) => b.sim - a.sim);

    // Reciprocal Rank Fusion (RRF) combining lexical/concept ranks + vector ranks
    const kRrf = 40;
    const fused = new Map();
    lex.items.forEach((it, idx) => {
      fused.set(it.id, {
        ...it,
        rrf: 1 / (kRrf + idx + 1),
        hasLex: true,
        hasVec: false,
      });
    });
    vecScored.slice(0, 15).forEach((it, idx) => {
      const add = (1 / (kRrf + idx + 1)) * (0.85 + Math.max(0, it.sim) * 0.5);
      const cur = fused.get(it.id);
      if (cur) {
        cur.rrf += add;
        cur.sim = it.sim;
        cur.hasVec = true;
        cur.matchType = "hybrid";
      } else {
        fused.set(it.id, {
          id: it.id,
          chapter: it.chapter,
          title: it.title,
          fact: it.fact,
          level: it.level,
          hits: it.hits,
          tags: it.tags,
          sim: it.sim,
          matchType: "semantic",
          rrf: add,
          hasLex: false,
          hasVec: true,
        });
      }
    });

    let items = Array.from(fused.values())
      .map((it) => ({
        id: it.id,
        chapter: it.chapter,
        title: it.title,
        fact: it.fact,
        level: it.level,
        hits: it.hits,
        tags: it.tags,
        matchType: it.hasLex && it.hasVec ? "hybrid" : it.matchType,
        ...(it.sim != null ? { sim: Number(it.sim.toFixed(4)) } : {}),
        score: Number((it.rrf * 100).toFixed(4)),
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);

    let totalChars = 0;
    const capped = [];
    for (const it of items) {
      const len = (it.fact || "").length + (it.title || "").length;
      if (totalChars + len > maxChars && capped.length > 0) break;
      totalChars += len;
      capped.push(it);
    }
    items = capped;

    return {
      hit: items.length > 0,
      reason: items.length > 0 ? "matched" : "no-match",
      hybrid: true,
      ms: performance.now() - t0,
      items,
    };
  }

  // ---------- entry helpers ----------
  _genId() {
    return "e_" + Date.now().toString(36) + "_" + crypto.randomBytes(4).toString("hex");
  }

  _getEntry(id) {
    const r = this.db.prepare("SELECT * FROM entries WHERE id = ?").get(id);
    return r ? this._formatEntry(r) : null;
  }

  _formatEntry(r) {
    return {
      id: r.id,
      chapter: r.chapter,
      title: r.title,
      fact: r.fact,
      tags: safeParseJson(r.tags_json, []),
      hits: r.hits,
      level: r.level,
      status: r.status,
      superseded_by: r.superseded_by || null,
      source: r.source,
      created_at: r.created_at,
      updated_at: r.updated_at,
      last_hit_at: r.last_hit_at
    };
  }

  _findDuplicate(chapter, fact, tokens) {
    const exact = this.db
      .prepare("SELECT * FROM entries WHERE status='active' AND fact = ? LIMIT 1")
      .get(fact);
    if (exact) return exact;
    if (!tokens.length) return null;
    const ftsQ = buildFtsQuery(tokens.slice(0, 16));
    if (!ftsQ) return null;
    let cands = [];
    try {
      cands = this.db
        .prepare(
          `SELECT e.* FROM entries_fts
           JOIN entries e ON e.id = entries_fts.id
           WHERE entries_fts MATCH ? AND e.status='active' AND e.chapter = ?
           LIMIT 8`
        )
        .all(ftsQ, chapter);
    } catch {
      return null;
    }
    const idSig = (s) =>
      (String(s || "").toLowerCase().match(/[a-z0-9]+/g) || []).sort().join("|");
    const myIdSig = idSig(fact);
    const mySet = new Set(tokens.filter((t) => !t.startsWith("c_")));
    for (const c of cands) {
      if (idSig(c.fact) !== myIdSig) continue;
      const cSet = new Set(
        (c.tokens || "").split(/\s+/).filter((t) => t && !t.startsWith("c_"))
      );
      const inter = [...mySet].filter((t) => cSet.has(t)).length;
      const union = mySet.size + cSet.size - inter;
      const j = union > 0 ? inter / union : 0;
      if (j >= 0.85) return c;
    }
    return null;
  }

  _escapeLike(str) {
    return String(str ?? "").replace(/[\\%_]/g, (ch) => "\\" + ch);
  }

  _findReplaceTargets(replaces, chapter, excludeId = "") {
    const needle = String(replaces ?? "").trim();
    if (!needle) return { mode: null, matches: [] };

    // 1) Exact entry ID match takes strict precedence over keyword matching
    const byId = this.db
      .prepare("SELECT * FROM entries WHERE id = ? AND status = 'active' LIMIT 1")
      .get(needle);
    if (byId) {
      return { mode: "id", matches: byId.id === excludeId ? [] : [byId] };
    }

    // 2) Guard against overly short or wildcard-only patterns wiping unrelated memories
    const stripped = needle.replace(/[\\%_\s]+/g, "");
    if (stripped.length < 2) {
      return { mode: "keyword", matches: [] };
    }

    const out = [];
    const seen = new Set();
    const like = `%${this._escapeLike(needle)}%`;
    const subRows = this.db
      .prepare(
        `SELECT * FROM entries
         WHERE status='active' AND chapter = ?
           AND (fact LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\' OR tags_json LIKE ? ESCAPE '\\')
         ORDER BY updated_at DESC
         LIMIT 10`
      )
      .all(chapter, like, like, like);
    for (const r of subRows) {
      if (r.id !== excludeId && !seen.has(r.id)) {
        out.push(r);
        seen.add(r.id);
      }
    }

    const tokens = tokenize(needle);
    if (tokens && tokens.length && out.length < 10) {
      const ftsQ = buildFtsQuery(tokens.slice(0, 16));
      if (ftsQ) {
        try {
          const cands = this.db
            .prepare(
              `SELECT e.* FROM entries_fts
               JOIN entries e ON e.id = entries_fts.id
               WHERE entries_fts MATCH ? AND e.status='active' AND e.chapter = ?
               LIMIT 10`
            )
            .all(ftsQ, chapter);
          const mySet = new Set(tokens);
          for (const c of cands) {
            if (out.length >= 10) break;
            if (c.id === excludeId || seen.has(c.id)) continue;
            const cSet = new Set((c.tokens || "").split(/\s+/).filter((t) => t && !t.startsWith("c_")));
            const inter = [...mySet].filter((t) => cSet.has(t)).length;
            const coverage = mySet.size > 0 ? inter / mySet.size : 0;
            if (coverage >= 0.75) {
              out.push(c);
              seen.add(c.id);
            }
          }
        } catch {
          /* ignore */
        }
      }
    }
    return { mode: "keyword", matches: out };
  }

  // ---------- write ----------
  write({
    chapter = "02-prefs",
    title = "",
    fact = "",
    tags = [],
    delta = 1,
    replaces = "",
    source = "manual"
  } = {}) {
    if (!fact || !String(fact).trim()) {
      return { ok: false, kind: "error", entry: null, replacedCount: 0, replacedItems: [], message: "empty fact" };
    }
    fact = String(fact).trim();
    title = String(title || "").trim();
    tags = Array.isArray(tags) ? tags.filter(Boolean).map(String) : [];
    const d = Number.isFinite(Number(delta)) ? Math.trunc(Number(delta)) : 1;
    const now = Date.now();
    const rawText = `${title} ${fact} ${tags.join(" ")}`;
    const tokens = tokenize(rawText);
    const concepts = expandConcepts(rawText);
    const tokensStr = Array.from(new Set([...tokens, ...concepts])).join(" ");

    return this._withTransaction(() => {
      // Weaken/delete path
      if (d < 0) {
        const target = this._findDuplicate(chapter, fact, tokens);
        if (!target) {
          return {
            ok: false,
            kind: "not-found",
            entry: null,
            replacedCount: 0,
            replacedItems: [],
            message: "no matching entry to weaken"
          };
        }
        const newHits = Math.max(0, target.hits + d);
        if (newHits <= 0) {
          this.db
            .prepare("UPDATE entries SET status='archived', updated_at=? WHERE id=?")
            .run(now, target.id);
          this._deleteFromFts(target.id);
          return {
            ok: true,
            kind: "deleted",
            entry: this._getEntry(target.id),
            replacedCount: 0,
            replacedItems: [],
            message: "weakened to zero -> archived"
          };
        }
        const newLevel = newHits >= 3 ? 3 : newHits >= 2 ? 2 : 1;
        this.db
          .prepare("UPDATE entries SET hits=?, level=?, updated_at=? WHERE id=?")
          .run(newHits, newLevel, now, target.id);
        return {
          ok: true,
          kind: "weakened",
          entry: this._getEntry(target.id),
          replacedCount: 0,
          replacedItems: [],
          message: "weakened"
        };
      }

      const dup = this._findDuplicate(chapter, fact, tokens);
      let entryId;
      let kind;
      if (dup) {
        const newHits = dup.hits + d;
        const newLevel = newHits >= 3 ? 3 : newHits >= 2 ? 2 : 1;
        this.db
          .prepare("UPDATE entries SET hits=?, level=?, updated_at=?, last_hit_at=? WHERE id=?")
          .run(newHits, newLevel, now, now, dup.id);
        entryId = dup.id;
        kind = "updated";
      } else {
        entryId = this._genId();
        const initHits = Math.max(1, d);
        const initLevel = initHits >= 3 ? 3 : initHits >= 2 ? 2 : 1;
        this.db
          .prepare("INSERT OR IGNORE INTO chapters(slug, title, keywords, updated_at) VALUES (?, ?, ?, ?)")
          .run(chapter, chapter, chapter, now);
        this.db
          .prepare(
            `INSERT INTO entries(id, chapter, title, fact, tags_json, tokens, hits, level, status, source, created_at, updated_at, last_hit_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`
          )
          .run(entryId, chapter, title, fact, JSON.stringify(tags), tokensStr, initHits, initLevel, source, now, now, now);
        this._insertIntoFts(entryId, title, fact, tags, tokensStr);
        kind = "inserted";
      }

      let replacedCount = 0;
      let replaceMode = null;
      const replacedItems = [];
      if (replaces) {
        const rep = this._findReplaceTargets(replaces, chapter, entryId);
        replaceMode = rep.mode;
        const repStmt = this.db.prepare(
          "UPDATE entries SET status='superseded', superseded_by=?, updated_at=? WHERE id=?"
        );
        for (const m of rep.matches) {
          if (m.id === entryId) continue;
          repStmt.run(entryId, now, m.id);
          this._deleteFromFts(m.id);
          replacedCount++;
          replacedItems.push({ id: m.id, chapter: m.chapter, title: m.title, fact: m.fact });
        }
      }

      return {
        ok: true,
        kind,
        entry: this._getEntry(entryId),
        replacedCount,
        replaceMode,
        replacedItems,
        message: kind,
      };
    });
  }

  forget(id, { hard = false, purge = false } = {}) {
    const cleanId = String(id || "").trim();
    if (!cleanId) {
      return { ok: false, id: "", kind: "error", entry: null, message: "entry id is required" };
    }
    const existing = this._getEntry(cleanId);
    if (!existing) {
      return { ok: false, id: cleanId, kind: "not-found", entry: null, message: `entry not found: ${cleanId}` };
    }
    const now = Date.now();
    const res = this._withTransaction(() => {
      this._deleteFromFts(cleanId);
      if (purge) {
        this.db
          .prepare("UPDATE entries SET title='', fact='', tags_json='[]', tokens='', source='purged' WHERE id = ?")
          .run(cleanId);
        this.db.prepare("UPDATE entries SET superseded_by = NULL WHERE superseded_by = ?").run(cleanId);
        this.db.prepare("DELETE FROM entries WHERE id = ?").run(cleanId);
        return { ok: true, id: cleanId, kind: "purged", purged: true, entry: existing, message: `purged ${cleanId}` };
      }
      if (hard) {
        this.db.prepare("DELETE FROM entries WHERE id = ?").run(cleanId);
        return { ok: true, id: cleanId, kind: "deleted", purged: false, entry: existing, message: `deleted ${cleanId}` };
      }
      this.db
        .prepare("UPDATE entries SET status = 'archived', updated_at = ? WHERE id = ?")
        .run(now, cleanId);
      return {
        ok: true,
        id: cleanId,
        kind: "archived",
        purged: false,
        entry: this._getEntry(cleanId),
        message: `archived ${cleanId}`
      };
    });

    if (purge) {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      this.db.exec("VACUUM;");
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    }
    return res;
  }

  ingestBatch(items = [], { source = "import" } = {}) {
    if (!Array.isArray(items)) items = [];
    const stats = { inserted: 0, deduped: 0, replaced: 0, skipped: 0 };
    return this._withTransaction(() => {
      for (const it of items) {
        if (!it || !it.fact) {
          stats.skipped++;
          continue;
        }
        const res = this.write({
          chapter: it.chapter || "02-prefs",
          title: it.title || "",
          fact: it.fact,
          tags: it.tags || [],
          delta: it.delta ?? 1,
          replaces: it.replaces || "",
          source
        });
        if (!res.ok) {
          stats.skipped++;
          continue;
        }
        if (res.kind === "inserted") {
          stats.inserted++;
          stats.replaced += res.replacedCount;
        } else if (res.kind === "updated" || res.kind === "weakened") {
          stats.deduped++;
          stats.replaced += res.replacedCount;
        } else {
          stats.skipped++;
        }
      }
      return stats;
    });
  }

  // ---------- traits ----------
  _getTraits() {
    const rows = this.db.prepare("SELECT key, value FROM traits ORDER BY rowid ASC").all();
    const out = {};
    for (const r of rows) out[r.key] = r.value;
    if (Object.keys(out).length === 0) {
      return { ...DEFAULT_TRAITS };
    }
    return out;
  }

  getPreset() {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'persona_preset'").get();
    if (row?.value) return row.value;
    const keys = Object.keys(this._getTraits());
    if (keys.includes("clingy") || keys.includes("cute")) return "companion";
    return "assistant";
  }

  applyPreset(presetName, { reason = "" } = {}) {
    const spec = PERSONA_PRESETS[presetName];
    if (!spec) {
      throw new Error(`Unknown preset "${presetName}". Available: ${Object.keys(PERSONA_PRESETS).join(", ")}`);
    }
    const now = Date.now();
    const snapshotId = this._withTransaction(() => {
      const before = this._getTraits();
      const snapId = this._saveSnapshot(now, reason || `preset:${presetName}`, before);
      this.db.prepare("DELETE FROM traits").run();
      const ins = this.db.prepare("INSERT INTO traits(key, value, updated_at) VALUES (?, ?, ?)");
      for (const [k, v] of Object.entries(spec.traits)) ins.run(k, v, now);
      this.db
        .prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('persona_preset', ?)")
        .run(presetName);
      return snapId;
    });
    this._frozenPrefix = this._buildPrefix();
    return { ok: true, preset: presetName, label: spec.label, snapshotId, traits: this._getTraits() };
  }

  _saveSnapshot(at, reason, traits) {
    const id = "snap_" + at.toString(36) + "_" + crypto.randomBytes(3).toString("hex");
    this.db
      .prepare("INSERT INTO snapshots(id, at, reason, traits_json) VALUES (?, ?, ?, ?)")
      .run(id, at, reason || "", JSON.stringify(traits));
    const rows = this.db.prepare("SELECT id FROM snapshots ORDER BY at DESC").all();
    if (rows.length > 30) {
      const del = this.db.prepare("DELETE FROM snapshots WHERE id = ?");
      for (const r of rows.slice(30)) del.run(r.id);
    }
    return id;
  }

  tune({ changes = {}, reason = "", allowCustom = false } = {}) {
    const now = Date.now();
    return this._withTransaction(() => {
      const before = this._getTraits();
      const after = { ...before };
      const applied = {};
      const ignored = {};
      for (const [k, raw] of Object.entries(changes || {})) {
        const key = String(k || "").trim();
        if (!key) continue;
        const isKnown = key in before;
        if (!isKnown) {
          if (!allowCustom) {
            ignored[key] = "unknown trait for current preset (set allowCustom=true to add)";
            continue;
          }
          if (!/^[a-z][a-z0-9_-]{1,23}$/i.test(key)) {
            ignored[key] = "invalid custom trait key (must match /^[a-z][a-z0-9_-]{1,23}$/i)";
            continue;
          }
        }
        const delta = Math.max(-8, Math.min(8, Math.trunc(Number(raw) || 0)));
        if (delta === 0) {
          ignored[key] = "zero delta";
          continue;
        }
        const cur = isKnown ? before[key] : 50;
        const next = Math.max(0, Math.min(100, cur + delta));
        if (next !== cur || !isKnown) {
          after[key] = next;
          applied[key] = next - cur;
        } else {
          ignored[key] = "already at boundary (0 or 100)";
        }
      }
      if (Object.keys(applied).length === 0) {
        return {
          ok: true,
          snapshotId: null,
          before,
          after: before,
          applied,
          ignored,
          message: Object.keys(ignored).length
            ? `no changes (ignored: ${Object.keys(ignored).join(", ")})`
            : "no changes"
        };
      }
      const snapshotId = this._saveSnapshot(now, reason || "tune", before);
      const upd = this.db.prepare(
        "INSERT OR REPLACE INTO traits(key, value, updated_at) VALUES (?, ?, ?)"
      );
      for (const [k, v] of Object.entries(after)) upd.run(k, v, now);
      return {
        ok: true,
        snapshotId,
        before,
        after,
        applied,
        ignored,
        message: `tuned: ${JSON.stringify(applied)}`
      };
    });
  }

  rollback(snapshotId = "") {
    return this._withTransaction(() => {
      let snap;
      if (snapshotId) {
        snap = this.db.prepare("SELECT * FROM snapshots WHERE id = ?").get(snapshotId);
      } else {
        snap = this.db.prepare("SELECT * FROM snapshots ORDER BY at DESC LIMIT 1").get();
      }
      if (!snap) {
        return {
          ok: false,
          snapshotId: "",
          traits: this._getTraits(),
          message: "no snapshot found"
        };
      }
      const traits = safeParseJson(snap.traits_json, {});
      const now = Date.now();
      this.db.prepare("DELETE FROM traits").run();
      const upd = this.db.prepare(
        "INSERT OR REPLACE INTO traits(key, value, updated_at) VALUES (?, ?, ?)"
      );
      for (const [k, v] of Object.entries(traits)) {
        if (k && Number.isFinite(Number(v))) upd.run(k, Math.trunc(Number(v)), now);
      }
      return {
        ok: true,
        snapshotId: snap.id,
        traits: this._getTraits(),
        message: `restored ${snap.id}`
      };
    });
  }

  reflect({ summary = "", entries = [], changes = {}, reason = "", allowCustom = false } = {}) {
    const now = Date.now();
    const day = new Date(now).toISOString().slice(0, 10);
    return this._withTransaction(() => {
      const changesJson = changes && Object.keys(changes).length ? JSON.stringify(changes) : null;
      const info = this.db
        .prepare("INSERT INTO diary(at, day, summary, changes_json) VALUES (?, ?, ?, ?)")
        .run(now, day, summary || "", changesJson);
      const diaryId = Number(info.lastInsertRowid);

      let insertedEntries = 0;
      let replacedTotal = 0;
      for (const e of entries || []) {
        if (!e || !e.fact) continue;
        const res = this.write({
          chapter: e.chapter || "02-prefs",
          title: e.title || "",
          fact: e.fact,
          tags: e.tags || [],
          delta: e.delta ?? 1,
          replaces: e.replaces || "",
          source: "reflect"
        });
        if (res.ok) {
          if (res.kind === "inserted") insertedEntries++;
          replacedTotal += res.replacedCount;
        }
      }

      let tuned = null;
      if (changes && Object.keys(changes).length) {
        tuned = this.tune({ changes, reason: reason || "reflect", allowCustom: Boolean(allowCustom) });
      }

      return {
        ok: true,
        diaryId,
        insertedEntries,
        replacedTotal,
        tuned,
        message: "reflected"
      };
    });
  }

  dream({ decayDays = 45, dryRun = false } = {}) {
    const now = Date.now();
    const cutoff = now - decayDays * 86400000;

    const decayCandidates = this.db
      .prepare(
        `SELECT * FROM entries
         WHERE status='active' AND level=1 AND last_hit_at < ? AND updated_at < ?`
      )
      .all(cutoff, cutoff);

    const allActive = this.db
      .prepare(
        "SELECT * FROM entries WHERE status='active' ORDER BY hits DESC, level DESC, updated_at DESC"
      )
      .all();

    const merges = [];
    const dropped = new Set();
    for (let i = 0; i < allActive.length; i++) {
      const a = allActive[i];
      if (dropped.has(a.id)) continue;
      const aSet = new Set((a.tokens || "").split(/\s+/).filter(Boolean));
      for (let j = i + 1; j < allActive.length; j++) {
        const b = allActive[j];
        if (dropped.has(b.id)) continue;
        const bSet = new Set((b.tokens || "").split(/\s+/).filter(Boolean));
        const inter = [...aSet].filter((t) => bSet.has(t)).length;
        const union = aSet.size + bSet.size - inter;
        const j2 = union > 0 ? inter / union : 0;
        if (j2 >= 0.85) {
          merges.push({ keep: a, drop: b });
          dropped.add(b.id);
        }
      }
    }

    const mergedIds = new Set(merges.map((m) => m.drop.id));
    const archives = decayCandidates.filter((e) => !mergedIds.has(e.id));

    if (dryRun) {
      return {
        dryRun: true,
        archivedCount: archives.length,
        mergedCount: merges.length,
        activeRemaining: allActive.length,
        dbBytes: this._dbBytes()
      };
    }

    this.db.exec("BEGIN");
    try {
      const archStmt = this.db.prepare(
        "UPDATE entries SET status='archived', updated_at=? WHERE id=?"
      );
      for (const e of archives) {
        archStmt.run(now, e.id);
        this._deleteFromFts(e.id);
      }

      const mergeKeepStmt = this.db.prepare(
        "UPDATE entries SET hits=?, level=?, updated_at=? WHERE id=?"
      );
      const mergeDropStmt = this.db.prepare(
        "UPDATE entries SET status='merged', superseded_by=?, updated_at=? WHERE id=?"
      );
      for (const m of merges) {
        const newHits = m.keep.hits + m.drop.hits;
        const newLevel = newHits >= 3 ? 3 : newHits >= 2 ? 2 : 1;
        mergeKeepStmt.run(newHits, newLevel, now, m.keep.id);
        mergeDropStmt.run(m.keep.id, now, m.drop.id);
        this._deleteFromFts(m.drop.id);
      }

      this.db.exec("COMMIT");
    } catch (e) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw e;
    }

    const activeRemaining = this.db
      .prepare("SELECT COUNT(*) AS c FROM entries WHERE status='active'")
      .get().c;
    return {
      dryRun: false,
      archivedCount: archives.length,
      mergedCount: merges.length,
      activeRemaining,
      dbBytes: this._dbBytes()
    };
  }

  _dbBytes() {
    try {
      return fs.statSync(this.dbPath).size;
    } catch {
      return 0;
    }
  }

  // ---------- migrate ----------
  migrateFromV1(v1StateJsonPath) {
    const stats = { entries: 0, traits: 0, diary: 0, snapshots: 0, skipped: 0, message: "" };
    if (!v1StateJsonPath || !fs.existsSync(v1StateJsonPath)) {
      stats.message = "file not found";
      return stats;
    }
    let data;
    try {
      data = JSON.parse(fs.readFileSync(v1StateJsonPath, "utf8"));
    } catch (e) {
      stats.message = "parse error: " + e.message;
      return stats;
    }
    const marker = this.db.prepare("SELECT value FROM meta WHERE key = 'v1_migrated_at'").get();
    if (marker) {
      stats.message = "already migrated at " + marker.value;
      return stats;
    }

    const w = data.soulbook || data;
    const entries = w.entries || [];
    const traits = w.traits || {};
    const diary = w.diary || [];
    const snapshots = w.snapshots || [];
    const now = Date.now();

    this.db.exec("BEGIN");
    try {
      const insEntry = this.db.prepare(
        `INSERT OR IGNORE INTO entries(id, chapter, title, fact, tags_json, tokens, hits, level, status, superseded_by, source, created_at, updated_at, last_hit_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const e of entries) {
        if (!e || !e.fact) {
          stats.skipped++;
          continue;
        }
        const id = e.id || this._genId();
        const exists = this.db.prepare("SELECT id FROM entries WHERE id=?").get(id);
        if (exists) {
          stats.skipped++;
          continue;
        }
        const chapter = e.chapter || "02-prefs";
        const title = e.title || "";
        const fact = String(e.fact);
        const tags = Array.isArray(e.tags) ? e.tags : [];
        const tokensStr = tokenize(`${title} ${fact} ${tags.join(" ")}`).join(" ");
        const hits = e.hits ?? 1;
        const level = e.level ?? (hits >= 3 ? 3 : hits >= 2 ? 2 : 1);
        const status = e.status || "active";
        const created = e.created_at ?? e.createdAt ?? now;
        const updated = e.updated_at ?? e.updatedAt ?? created;
        const lastHit = e.last_hit_at ?? e.lastHitAt ?? updated;
        insEntry.run(
          id,
          chapter,
          title,
          fact,
          JSON.stringify(tags),
          tokensStr,
          hits,
          level,
          status,
          e.superseded_by || e.supersededBy || null,
          e.source || "v1-import",
          created,
          updated,
          lastHit
        );
        if (status === "active") {
          try {
            this._insertIntoFts(id, title, fact, tags, tokensStr);
          } catch {
            /* ignore */
          }
        }
        stats.entries++;
      }

      const insTrait = this.db.prepare(
        "INSERT OR REPLACE INTO traits(key, value, updated_at) VALUES (?, ?, ?)"
      );
      for (const [k, v] of Object.entries(traits)) {
        if (!(k in DEFAULT_TRAITS)) continue;
        insTrait.run(k, Math.max(0, Math.min(100, Math.trunc(Number(v) || 0))), now);
        stats.traits++;
      }

      const insDiary = this.db.prepare(
        "INSERT INTO diary(at, day, summary, changes_json) VALUES (?, ?, ?, ?)"
      );
      for (const d of diary) {
        if (!d) continue;
        const at = d.at ?? d.timestamp ?? now;
        const day = d.day || new Date(at).toISOString().slice(0, 10);
        const summary = d.summary || d.text || "";
        const changes = d.changes ? JSON.stringify(d.changes) : null;
        insDiary.run(at, day, summary, changes);
        stats.diary++;
      }

      const insSnap = this.db.prepare(
        "INSERT OR IGNORE INTO snapshots(id, at, reason, traits_json) VALUES (?, ?, ?, ?)"
      );
      for (const s of snapshots) {
        if (!s) continue;
        const at = s.at ?? now;
        const id = s.id || "snap_v1_" + at;
        const reason = s.reason || "v1-import";
        const traitsJson = JSON.stringify(s.traits || s.traits_json || {});
        insSnap.run(id, at, reason, traitsJson);
        stats.snapshots++;
      }

      this.db
        .prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('v1_migrated_at', ?)")
        .run(String(now));
      this.db.exec("COMMIT");
    } catch (e) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw e;
    }

    stats.message = "migrated";
    return stats;
  }

  // ---------- reads ----------
  listEntries({ chapter, level, limit = 50 } = {}) {
    const conds = ["status = 'active'"];
    const params = [];
    if (chapter) {
      conds.push("chapter = ?");
      params.push(chapter);
    }
    if (level != null) {
      conds.push("level = ?");
      params.push(level);
    }
    const sql = `SELECT * FROM entries WHERE ${conds.join(" AND ")}
                 ORDER BY level DESC, hits DESC, updated_at DESC LIMIT ?`;
    params.push(limit);
    const rows = this.db.prepare(sql).all(...params);
    return rows.map((r) => this._formatEntry(r));
  }

  readChapter(slug) {
    const ch = this.db.prepare("SELECT * FROM chapters WHERE slug = ?").get(slug);
    if (!ch) return { chapter: null, entries: [] };
    const rows = this.db
      .prepare(
        "SELECT * FROM entries WHERE chapter = ? AND status='active' ORDER BY level DESC, hits DESC, updated_at DESC LIMIT 200"
      )
      .all(slug);
    return {
      chapter: { slug: ch.slug, title: ch.title, keywords: ch.keywords, updated_at: ch.updated_at },
      entries: rows.map((r) => this._formatEntry(r))
    };
  }

  view(section = "summary") {
    if (section === "traits") return this._getTraits();
    if (section === "chapters") {
      return this.db.prepare("SELECT * FROM chapters ORDER BY slug").all();
    }
    if (section === "diary") {
      return this.db.prepare("SELECT * FROM diary ORDER BY at DESC LIMIT 100").all();
    }
    if (section === "snapshots") {
      return this.db.prepare("SELECT id, at, reason FROM snapshots ORDER BY at DESC LIMIT 30").all();
    }
    if (section === "learn_log") {
      return this.getLearnLogs({ limit: 30 });
    }
    if (section === "learn_queue") {
      return this.listLearnQueue({ status: "pending", limit: 30 });
    }
    if (section === "wiki") {
      return this.listWikis({ limit: 30 });
    }
    if (section === "prefix") return this._frozenPrefix;
    return {
      prefix: this._frozenPrefix,
      traits: this._getTraits(),
      stats: this.stats(),
      recentDiary: this.db.prepare("SELECT * FROM diary ORDER BY at DESC LIMIT 5").all()
    };
  }

  // ---------- active learning queue & daily log ----------
  _localDay(ts = Date.now()) {
    const d = new Date(ts);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  _localHm(ts = Date.now()) {
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }

  _normalizeTopic(topic) {
    return String(topic || "")
      .toLowerCase()
      .replace(/[\s\u3000\-_.,!?;:'"()（）【】《》「」『』、。，！？：；/\\]+/g, "")
      .trim();
  }

  getLearnLogFile() {
    return path.join(this.bookDir, "LEARN_LOG.md");
  }

  _insertIntoSingleLearnLog(day, block) {
    try {
      fs.mkdirSync(this.bookDir, { recursive: true });
      const filePath = this.getLearnLogFile();
      const header = `# 主动学习日志\n\n> 单文件按日期汇总（对应知识库：\`${this.dbPath}\`）\n\n`;
      let content = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : header;
      if (!content.trim()) content = header;

      const dayHeading = `## ${day}`;
      const idx = content.indexOf(dayHeading);
      if (idx !== -1) {
        const afterHeading = content.indexOf("\n", idx);
        const insertPos = afterHeading === -1 ? content.length : afterHeading + 1;
        const prefix = content.slice(0, insertPos).replace(/\n*$/, "\n\n");
        const rest = content.slice(insertPos).replace(/^\n+/, "");
        content = `${prefix}${block}\n\n${rest}`;
      } else {
        const firstSection = content.indexOf("\n## ");
        if (firstSection !== -1) {
          const head = content.slice(0, firstSection).replace(/\n*$/, "\n\n");
          const tail = content.slice(firstSection + 1);
          content = `${head}${dayHeading}\n\n${block}\n\n${tail}`;
        } else {
          content = `${content.replace(/\n*$/, "\n\n")}${dayHeading}\n\n${block}\n`;
        }
      }
      fs.writeFileSync(filePath, content, "utf8");
      return filePath;
    } catch {
      return "";
    }
  }

  _appendLearnMarkdown({ day, ts, trigger, category, topic, sources, chapter, title, summary, url, status, wikiSlug = "", wikiChars = 0, wikiRev = 0 }) {
    const triggerMap = {
      auto: "闲时自学",
      queue: "队列补课",
      chat: "聊中学",
      url: "链接研读",
      dream: "夜间整理",
    };
    const catMap = {
      tech: "前沿科技",
      meme: "网络热梗",
      news: "新闻趣事",
      general: "综合知识",
    };
    const hm = this._localHm(ts || Date.now());
    const tLabel = triggerMap[trigger] || trigger || "学习";
    const cLabel = catMap[category] || category || "综合";
    const srcStr = Array.isArray(sources) && sources.length ? sources.join(" / ") : "公开资料";
    const wikiTag = wikiSlug ? ` + \`wiki/${wikiSlug}.md\` (${wikiChars}字·v${wikiRev || 1})` : "";
    const chTag = chapter ? ` → \`${chapter}\`${wikiTag}` : wikiTag;
    const headTitle = title || topic;
    const lines = [
      `- **${hm}** \`[${tLabel} · ${cLabel}]\` **${headTitle}**${chTag}${status && status !== "learned" ? ` (${status})` : ""}`,
    ];
    if (topic && title && topic !== title) {
      lines.push(`  - 原主题：${topic}`);
    }
    lines.push(`  - 来源：${srcStr}${url ? ` (${url})` : ""}`);
    if (summary) {
      lines.push(`  - 干货：${String(summary).replace(/\s+/g, " ").trim()}`);
    }
    return this._insertIntoSingleLearnLog(day || this._localDay(ts || Date.now()), lines.join("\n"));
  }

  appendLearnLogNote(note, { day = "" } = {}) {
    if (!note || !String(note).trim()) return "";
    const targetDay = day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : this._localDay();
    const hm = this._localHm(Date.now());
    return this._insertIntoSingleLearnLog(targetDay, `- **${hm}** \`[自我迭代]\` ${String(note).trim()}`);
  }

  hasLearnedRecently(topic, { cooldownDays = 7 } = {}) {
    const norm = this._normalizeTopic(topic);
    if (!norm) return false;
    const cutoff = Date.now() - Math.max(1, Number(cooldownDays) || 7) * 86400000;
    const hit = this.db
      .prepare(
        `SELECT id, topic, status, created_at FROM learn_history
         WHERE topic_norm = ? AND created_at >= ? AND status IN ('learned', 'fetched')
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(norm, cutoff);
    if (hit) return true;

    const recentTitles = this.db
      .prepare("SELECT title FROM entries WHERE status='active' AND chapter IN ('04-knowledge', '03-memes') ORDER BY updated_at DESC LIMIT 200")
      .all();
    for (const r of recentTitles) {
      const rn = this._normalizeTopic(r.title);
      if (!rn) continue;
      if (rn === norm || (norm.length >= 4 && rn.includes(norm)) || (rn.length >= 4 && norm.includes(rn))) {
        return true;
      }
    }
    return false;
  }

  getRecentLearnedTopics({ days = 7, limit = 120 } = {}) {
    const cutoff = Date.now() - Math.max(1, Number(days) || 7) * 86400000;
    const rows = this.db
      .prepare("SELECT DISTINCT topic FROM learn_history WHERE created_at >= ? ORDER BY created_at DESC LIMIT ?")
      .all(cutoff, limit);
    const entries = this.db
      .prepare("SELECT title FROM entries WHERE status='active' AND chapter IN ('04-knowledge', '03-memes') ORDER BY updated_at DESC LIMIT ?")
      .all(limit);
    const out = new Set();
    for (const r of rows) if (r.topic) out.add(r.topic);
    for (const e of entries) if (e.title) out.add(e.title);
    return Array.from(out);
  }

  enqueueLearn({
    topic = "",
    reason = "",
    scope = "auto",
    category = "tech",
    priority = 5,
    force = false,
  } = {}) {
    const clean = String(topic || "").trim();
    if (!clean) return { ok: false, kind: "error", message: "empty topic" };
    const norm = this._normalizeTopic(clean);
    const existing = this.db
      .prepare("SELECT * FROM learn_queue WHERE topic_norm = ? AND status IN ('pending', 'in_progress') LIMIT 1")
      .get(norm);
    if (existing) {
      return { ok: true, kind: "duplicate", item: existing, message: `「${clean}」已在待学清单中` };
    }
    if (!force && this.hasLearnedRecently(clean, { cooldownDays: 7 })) {
      return { ok: true, kind: "cooldown", item: null, message: `「${clean}」近 7 天已学过，跳过重复入队` };
    }
    const now = Date.now();
    const id = `lq_${now.toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
    const prio = Math.min(10, Math.max(1, Math.trunc(Number(priority) || 5)));
    const sc = ["auto", "cn", "global"].includes(scope) ? scope : "auto";
    const cat = ["tech", "meme", "news", "general"].includes(category) ? category : "tech";
    this.db
      .prepare(
        `INSERT INTO learn_queue(id, topic, topic_norm, reason, scope, category, priority, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
      )
      .run(id, clean, norm, String(reason || "").trim(), sc, cat, prio, now, now);
    const item = this.db.prepare("SELECT * FROM learn_queue WHERE id = ?").get(id);
    return { ok: true, kind: "enqueued", item, message: `已加入待学清单：${clean}` };
  }

  listLearnQueue({ status = "pending", limit = 20 } = {}) {
    if (status === "all") {
      return this.db
        .prepare("SELECT * FROM learn_queue ORDER BY priority DESC, created_at ASC LIMIT ?")
        .all(limit);
    }
    return this.db
      .prepare("SELECT * FROM learn_queue WHERE status = ? ORDER BY priority DESC, created_at ASC LIMIT ?")
      .all(status, limit);
  }

  popNextLearnTopic() {
    const now = Date.now();
    // Recover stale in_progress items older than 30 min
    this.db
      .prepare("UPDATE learn_queue SET status='pending', updated_at=? WHERE status='in_progress' AND updated_at < ?")
      .run(now, now - 30 * 60000);
    const next = this.db
      .prepare("SELECT * FROM learn_queue WHERE status='pending' ORDER BY priority DESC, created_at ASC LIMIT 1")
      .get();
    if (!next) return null;
    this.db
      .prepare("UPDATE learn_queue SET status='in_progress', updated_at=? WHERE id=?")
      .run(now, next.id);
    return { ...next, status: "in_progress" };
  }

  completeLearnQueue(idOrTopic, { status = "done", entryId = "" } = {}) {
    const key = String(idOrTopic || "").trim();
    if (!key) return { ok: false, updated: 0 };
    const now = Date.now();
    const st = ["done", "skipped", "pending"].includes(status) ? status : "done";
    const doneAt = st === "done" || st === "skipped" ? now : null;
    let res = this.db
      .prepare("UPDATE learn_queue SET status=?, entry_id=?, updated_at=?, done_at=? WHERE id=?")
      .run(st, entryId || "", now, doneAt, key);
    if (!res.changes) {
      const norm = this._normalizeTopic(key);
      res = this.db
        .prepare(
          "UPDATE learn_queue SET status=?, entry_id=?, updated_at=?, done_at=? WHERE topic_norm=? AND status IN ('pending', 'in_progress')"
        )
        .run(st, entryId || "", now, doneAt, norm);
    }
    return { ok: true, updated: res.changes || 0 };
  }

  recordLearnHistory({
    topic = "",
    trigger = "chat",
    category = "tech",
    sources = [],
    chapter = "",
    title = "",
    summary = "",
    url = "",
    entryId = "",
    status = "learned",
    writeFile = true,
    wikiSlug = "",
    wikiChars = 0,
    wikiRev = 0,
  } = {}) {
    const now = Date.now();
    const day = this._localDay(now);
    const cleanTopic = String(topic || title || "").trim();
    if (!cleanTopic) return { ok: false, message: "empty topic" };
    const norm = this._normalizeTopic(cleanTopic);
    const id = `lh_${now.toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
    const srcList = Array.isArray(sources) ? sources.filter(Boolean).map(String) : [];
    this.db
      .prepare(
        `INSERT INTO learn_history(id, day, topic, topic_norm, trigger, category, sources_json, chapter, title, summary, url, entry_id, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        day,
        cleanTopic,
        norm,
        String(trigger || "chat"),
        String(category || "tech"),
        JSON.stringify(srcList),
        String(chapter || ""),
        String(title || ""),
        String(summary || ""),
        String(url || ""),
        String(entryId || ""),
        String(status || "learned"),
        now
      );
    let logFile = "";
    if (writeFile && status === "learned") {
      logFile = this._appendLearnMarkdown({
        day,
        ts: now,
        trigger,
        category,
        topic: cleanTopic,
        sources: srcList,
        chapter,
        title,
        summary,
        url,
        status,
        wikiSlug,
        wikiChars,
        wikiRev,
      });
    }
    return { ok: true, id, day, logFile };
  }

  // ---------- L2 Deep Technical Wiki (On-Demand, Zero Prefix Bloat) ----------
  getWikiDir() {
    return path.join(this.bookDir, "wiki");
  }

  _slugifyWiki(raw) {
    const cleaned = String(raw || "")
      .toLowerCase()
      .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, " ")
      .replace(/[^\u4e00-\u9fffa-z0-9\s\-_]+/g, " ")
      .trim()
      .replace(/[\s_]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 48);
    return cleaned || `note-${Date.now().toString(36)}`;
  }

  writeWiki({
    slug = "",
    title = "",
    summary = "",
    content = "",
    tags = [],
    sources = [],
    entryId = "",
    mode = "upsert",
  } = {}) {
    const cleanTitle = String(title || slug || "").trim();
    const cleanContent = String(content || "").trim();
    if (!cleanTitle || !cleanContent) {
      return { ok: false, message: "empty title or content" };
    }
    const cleanSlug = this._slugifyWiki(slug || cleanTitle);
    const titleNorm = this._normalizeTopic(cleanTitle);
    const now = Date.now();
    const day = this._localDay(now);
    const wikiDir = this.getWikiDir();
    fs.mkdirSync(wikiDir, { recursive: true });
    const filePath = path.join(wikiDir, `${cleanSlug}.md`);

    const existing = this.db.prepare("SELECT * FROM wiki_docs WHERE slug = ?").get(cleanSlug);
    const rev = existing ? Number(existing.revision || 1) + 1 : 1;
    const prevTags = existing ? safeParseJson(existing.tags_json, []) : [];
    const prevSources = existing ? safeParseJson(existing.sources_json, []) : [];
    const mergedTags = Array.from(new Set([...prevTags, ...(Array.isArray(tags) ? tags : [])].filter(Boolean).map(String)));
    const mergedSources = Array.from(new Set([...prevSources, ...(Array.isArray(sources) ? sources : [])].filter(Boolean).map(String)));
    const cleanSummary = String(summary || existing?.summary || cleanContent.slice(0, 140)).trim();

    let finalDoc = "";
    const metaHeader = [
      `# ${cleanTitle}`,
      "",
      `> **L2 深度技术手册** · 版本 \`v${rev}\` · 更新 \`${day}\` · 标签：${mergedTags.join(" / ") || "技术"} · 来源：${mergedSources.join(" / ") || "公开资料"}`,
      `>`,
      `> **一句话本质**：${cleanSummary}`,
      "",
    ].join("\n");

    if (existing && mode === "append" && fs.existsSync(filePath)) {
      const oldRaw = fs.readFileSync(filePath, "utf8");
      const bodyStart = oldRaw.indexOf("\n## ");
      const oldBody = bodyStart !== -1 ? oldRaw.slice(bodyStart + 1).trim() : oldRaw.trim();
      finalDoc = `${metaHeader}${oldBody}\n\n## 迭代补充 · ${day} (v${rev})\n\n${cleanContent}\n`;
    } else {
      finalDoc = `${metaHeader}${cleanContent}\n`;
    }

    fs.writeFileSync(filePath, finalDoc, "utf8");
    const chars = finalDoc.length;

    if (existing) {
      this.db
        .prepare(
          `UPDATE wiki_docs
           SET title=?, title_norm=?, summary=?, tags_json=?, sources_json=?, entry_id=?, file_path=?, revision=?, chars=?, updated_at=?
           WHERE slug=?`
        )
        .run(
          cleanTitle,
          titleNorm,
          cleanSummary,
          JSON.stringify(mergedTags),
          JSON.stringify(mergedSources),
          entryId || existing.entry_id || "",
          filePath,
          rev,
          chars,
          now,
          cleanSlug
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO wiki_docs(slug, title, title_norm, summary, tags_json, sources_json, entry_id, file_path, revision, chars, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          cleanSlug,
          cleanTitle,
          titleNorm,
          cleanSummary,
          JSON.stringify(mergedTags),
          JSON.stringify(mergedSources),
          entryId || "",
          filePath,
          rev,
          chars,
          now,
          now
        );
    }

    return { ok: true, slug: cleanSlug, title: cleanTitle, filePath, revision: rev, chars, mode: existing ? mode : "created" };
  }

  listWikis({ limit = 30 } = {}) {
    const lim = Math.min(100, Math.max(1, Number(limit) || 30));
    return this.db
      .prepare("SELECT * FROM wiki_docs ORDER BY updated_at DESC LIMIT ?")
      .all(lim)
      .map((r) => ({
        slug: r.slug,
        title: r.title,
        summary: r.summary,
        tags: safeParseJson(r.tags_json, []),
        sources: safeParseJson(r.sources_json, []),
        entryId: r.entry_id,
        filePath: r.file_path,
        revision: r.revision,
        chars: r.chars,
        updatedDay: this._localDay(r.updated_at),
        updatedAt: r.updated_at,
      }));
  }

  findWikiForEntry(entryId = "", title = "") {
    if (entryId) {
      const byId = this.db.prepare("SELECT slug, title, revision, chars FROM wiki_docs WHERE entry_id = ? LIMIT 1").get(entryId);
      if (byId) return byId;
    }
    if (title) {
      const norm = this._normalizeTopic(title);
      if (norm) {
        const byNorm = this.db.prepare("SELECT slug, title, revision, chars FROM wiki_docs WHERE title_norm = ? LIMIT 1").get(norm);
        if (byNorm) return byNorm;
      }
    }
    return null;
  }

  readWiki(slugOrQuery, { maxChars = 2800 } = {}) {
    const raw = String(slugOrQuery || "").trim();
    if (!raw) return { ok: false, message: "empty slug or query" };

    let row = this.db.prepare("SELECT * FROM wiki_docs WHERE slug = ?").get(this._slugifyWiki(raw));
    if (!row) {
      const norm = this._normalizeTopic(raw);
      if (norm) {
        const all = this.db.prepare("SELECT * FROM wiki_docs ORDER BY updated_at DESC LIMIT 100").all();
        row = all.find(
          (r) =>
            r.title_norm === norm ||
            (norm.length >= 3 && (r.title_norm.includes(norm) || norm.includes(r.title_norm))) ||
            r.slug.includes(this._slugifyWiki(raw))
        );
      }
    }
    if (!row) {
      const routed = this.route(raw, { force: true, maxItems: 5 });
      if (routed?.hit) {
        for (const it of routed.items || []) {
          const hit = this.db.prepare("SELECT * FROM wiki_docs WHERE entry_id = ? LIMIT 1").get(it.id);
          if (hit) {
            row = hit;
            break;
          }
        }
      }
    }
    if (!row) return { ok: false, message: `未找到与「${raw}」对应的深度技术手册。` };
    if (!fs.existsSync(row.file_path)) {
      return { ok: false, message: `手册文件丢失：${row.file_path}` };
    }
    let content = fs.readFileSync(row.file_path, "utf8");
    const cap = Math.max(400, Number(maxChars) || 2800);
    if (content.length > cap) {
      content = content.slice(0, cap - 24) + "\n…（已按上下文预算截断）";
    }
    return {
      ok: true,
      slug: row.slug,
      title: row.title,
      revision: row.revision,
      chars: row.chars,
      filePath: row.file_path,
      content,
    };
  }

  getLearnLogs({ day = "", limit = 20, status = "" } = {}) {
    const lim = Math.min(100, Math.max(1, Number(limit) || 20));
    let rows;
    if (day && status) {
      rows = this.db
        .prepare("SELECT * FROM learn_history WHERE day = ? AND status = ? ORDER BY created_at DESC LIMIT ?")
        .all(day, status, lim);
    } else if (day) {
      rows = this.db
        .prepare("SELECT * FROM learn_history WHERE day = ? ORDER BY created_at DESC LIMIT ?")
        .all(day, lim);
    } else if (status) {
      rows = this.db
        .prepare("SELECT * FROM learn_history WHERE status = ? ORDER BY created_at DESC LIMIT ?")
        .all(status, lim);
    } else {
      rows = this.db
        .prepare("SELECT * FROM learn_history ORDER BY created_at DESC LIMIT ?")
        .all(lim);
    }
    return rows.map((r) => ({
      id: r.id,
      day: r.day,
      time: this._localHm(r.created_at),
      topic: r.topic,
      trigger: r.trigger,
      category: r.category,
      sources: safeParseJson(r.sources_json, []),
      chapter: r.chapter,
      title: r.title,
      summary: r.summary,
      url: r.url,
      entryId: r.entry_id,
      status: r.status,
      createdAt: r.created_at,
    }));
  }

  todayLearnCount({ day = "", trigger = "" } = {}) {
    const targetDay = day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : this._localDay();
    if (trigger) {
      return this.db
        .prepare("SELECT COUNT(*) AS c FROM learn_history WHERE day = ? AND trigger = ? AND status IN ('learned', 'fetched')")
        .get(targetDay, trigger).c;
    }
    return this.db
      .prepare("SELECT COUNT(*) AS c FROM learn_history WHERE day = ? AND status = 'learned'")
      .get(targetDay).c;
  }

  stats() {
    const totalCount = this.db.prepare("SELECT COUNT(*) AS c FROM entries").get().c;
    const activeCount = this.db
      .prepare("SELECT COUNT(*) AS c FROM entries WHERE status='active'")
      .get().c;
    const byChapter = this.db
      .prepare("SELECT chapter, COUNT(*) AS c FROM entries WHERE status='active' GROUP BY chapter")
      .all();
    const byStatus = this.db
      .prepare("SELECT status, COUNT(*) AS c FROM entries GROUP BY status")
      .all();
    const byLevel = this.db
      .prepare(
        "SELECT level, COUNT(*) AS c FROM entries WHERE status='active' GROUP BY level ORDER BY level"
      )
      .all();
    const diaryCount = this.db.prepare("SELECT COUNT(*) AS c FROM diary").get().c;
    const snapshotCount = this.db.prepare("SELECT COUNT(*) AS c FROM snapshots").get().c;
    const embeddingCount = this.db.prepare("SELECT COUNT(*) AS c FROM embeddings").get().c;
    const today = this._localDay();
    const todayLearned = this.db
      .prepare("SELECT COUNT(*) AS c FROM learn_history WHERE day = ? AND status = 'learned'")
      .get(today).c;
    const pendingQueue = this.db
      .prepare("SELECT COUNT(*) AS c FROM learn_queue WHERE status = 'pending'")
      .get().c;
    const totalLearnHistory = this.db
      .prepare("SELECT COUNT(*) AS c FROM learn_history WHERE status = 'learned'")
      .get().c;
    const wikiCount = this.db.prepare("SELECT COUNT(*) AS c FROM wiki_docs").get().c;
    return {
      dbPath: this.dbPath,
      dbBytes: this._dbBytes(),
      preset: this.getPreset(),
      entries: { total: totalCount, active: activeCount, byChapter, byStatus, byLevel },
      embeddings: embeddingCount,
      diary: diaryCount,
      snapshots: snapshotCount,
      traits: this._getTraits(),
      learn: {
        day: today,
        todayLearned,
        pendingQueue,
        totalLearned: totalLearnHistory,
        wikiCount,
        wikiDir: this.getWikiDir(),
        logFile: this.getLearnLogFile(),
      },
    };
  }

  exportData({ format = "json" } = {}) {
    if (format === "json") {
      const entries = this.db
        .prepare("SELECT * FROM entries ORDER BY updated_at DESC")
        .all()
        .map((r) => this._formatEntry(r));
      const traits = this._getTraits();
      const chapters = this.db.prepare("SELECT * FROM chapters ORDER BY slug").all();
      const diary = this.db.prepare("SELECT * FROM diary ORDER BY at ASC").all();
      const snapshots = this.db.prepare("SELECT * FROM snapshots ORDER BY at ASC").all();
      return {
        exportedAt: Date.now(),
        version: 2,
        traits,
        chapters,
        entries,
        diary,
        snapshots
      };
    }
    if (format === "csv") {
      const entries = this.db.prepare("SELECT * FROM entries ORDER BY updated_at DESC").all();
      const header = "id,chapter,title,fact,level,hits,status,source,updated_at";
      const lines = [header];
      for (const e of entries) {
        const cols = [
          e.id,
          e.chapter,
          e.title,
          e.fact,
          e.level,
          e.hits,
          e.status,
          e.source,
          e.updated_at
        ].map((v) => {
          const s = String(v ?? "");
          if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
          return s;
        });
        lines.push(cols.join(","));
      }
      return lines.join("\n");
    }
    if (format === "md" || format === "markdown") {
      const traits = this._getTraits();
      const chapters = this.db.prepare("SELECT * FROM chapters ORDER BY slug").all();
      const entries = this.db
        .prepare("SELECT * FROM entries WHERE status='active' ORDER BY chapter ASC, level DESC, hits DESC, updated_at DESC")
        .all()
        .map((r) => this._formatEntry(r));
      const diary = this.db.prepare("SELECT * FROM diary ORDER BY at DESC LIMIT 30").all();
      const lines = [
        "# SoulBook Export",
        "",
        `> Exported: ${new Date().toISOString()} · Active entries: ${entries.length}`,
        "",
        "## Personality Traits (0-100)",
        "",
        ...Object.entries(traits).map(([k, v]) => `- **${TRAIT_LABELS[k] || k}** (\`${k}\`): ${v}`),
        ""
      ];
      const byCh = new Map();
      for (const e of entries) {
        if (!byCh.has(e.chapter)) byCh.set(e.chapter, []);
        byCh.get(e.chapter).push(e);
      }
      for (const ch of chapters) {
        const list = byCh.get(ch.slug) || [];
        lines.push(`## ${ch.slug} · ${ch.title} (${list.length})`, "");
        if (!list.length) {
          lines.push("_(empty)_", "");
        } else {
          for (const e of list) {
            const tags = e.tags?.length ? ` · tags: ${e.tags.join(", ")}` : "";
            lines.push(`- **[L${e.level}] ${e.title || e.fact}** — ${e.fact}${tags}`);
          }
          lines.push("");
        }
      }
      if (diary.length) {
        lines.push("## Growth Diary", "");
        for (const d of diary) {
          const text = d.summary || d.changes_json || "(reflection logged)";
          lines.push(`- **${d.day}**: ${text}`);
        }
        lines.push("");
      }
      return lines.join("\n");
    }
    throw new Error(`exportData: unsupported format "${format}"`);
  }

  close() {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        /* ignore */
      }
      this.db = null;
    }
    this._opened = false;
  }
}

export default SoulBookDB;
