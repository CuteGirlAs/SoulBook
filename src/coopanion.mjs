import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SoulBookDB } from "./db.mjs";
import { learnTopic, deepLearnTopic, fetchPublicUrl, discoverTopics } from "./web-learn.mjs";

const ENV_PROMPT_FILE = fileURLToPath(new URL("../ENV_PROMPT.md", import.meta.url));

const DEFAULTS = Object.freeze({
  enabled: true,
  bookDir: "",
  autoLearnEnabled: true,
  dailyLearnCap: 8,
  learnGapMinutes: 90,
  quietFrom: 2,
  quietTo: 8,
  learnCategories: ["tech", "meme", "news"],
  autoDreamAt: "23:30",
  shareInteresting: true,
  proxyUrl: "",
});

const TOOL_SPECS = [
  {
    name: "soulbook_lookup",
    description: "查阅记忆之书：op=route(快速L1检索)|deep(按需翻阅L2深度技术手册)|chapter|view（section含 summary/toc/traits/entries/diary/snapshots/learn_log/learn_queue/wiki）",
    tags: ["read"],
    parameters: {
      type: "object",
      properties: {
        op: { type: "string", enum: ["route", "deep", "chapter", "view"] },
        query: { type: "string" },
        slug: { type: "string", description: "L2深度技术手册的 slug（用于 op=deep）" },
        chapter: { type: "string" },
        section: {
          type: "string",
          enum: ["summary", "toc", "traits", "entries", "diary", "snapshots", "learn_log", "learn_queue", "wiki"],
        },
        day: { type: "string", description: "可选 YYYY-MM-DD，用于查看指定日期的学习日志" },
        force: { type: "boolean" },
      },
      required: ["op"],
    },
  },
  {
    name: "soulbook_write",
    description: "写入记忆之书：op=write|tune|reflect|dream|rollback。学硬核技术时同时传 fact(L1极简索引<=180字) 和 deepNote(L2深度技术手册600~1600字，含原理/用法示例/对比/踩坑)",
    tags: ["act"],
    parameters: {
      type: "object",
      properties: {
        op: { type: "string", enum: ["write", "tune", "reflect", "dream", "rollback"] },
        chapter: { type: "string" },
        title: { type: "string" },
        fact: { type: "string", description: "L1精炼干货/一句话本质（<=220字）" },
        deepNote: { type: "string", description: "可选：硬核技术的 L2 深度手册正文（Markdown，含核心原理/用法代码/场景对比/踩坑，600~1800字）" },
        wikiSlug: { type: "string", description: "可选：指定/复用已有深度手册的 slug" },
        wikiMode: { type: "string", enum: ["upsert", "append"], description: "upsert覆盖新版 / append增量迭代补充旧手册" },
        tags: { type: "array", items: { type: "string" } },
        delta: { type: "object" },
        replaces: { type: "string" },
        changes: { type: "object" },
        reason: { type: "string" },
        summary: { type: "string" },
        entries: { type: "array" },
        snapshotId: { type: "string" },
        learnTopic: { type: "string", description: "若本条来自联网/自主学习，填原学习主题以自动关联学习日志" },
        category: { type: "string", enum: ["tech", "meme", "news", "general"] },
        sources: { type: "array", items: { type: "string" } },
        force: { type: "boolean" },
      },
      required: ["op"],
    },
  },
  {
    name: "soulbook_learn",
    description: "国内外联网自学/深读技术文档与README/待学队列/热点发现/日志/立即触发自学：op=search|queue_add|queue_list|discover|log|auto_now（默认search）",
    tags: ["read"],
    parameters: {
      type: "object",
      properties: {
        op: { type: "string", enum: ["search", "queue_add", "queue_list", "discover", "log", "auto_now"] },
        query: { type: "string", description: "要查或加入待学清单的关键词/主题" },
        url: { type: "string", description: "公开网页、GitHub 或 X/Twitter 帖子链接" },
        scope: { type: "string", enum: ["auto", "cn", "global"] },
        depth: { type: "string", enum: ["auto", "quick", "deep"], description: "deep=二跳抓GitHub README/论文/长文正文；quick=轻量快查；auto=技术题自动深读" },
        category: { type: "string", enum: ["tech", "meme", "news", "general"] },
        reason: { type: "string", description: "加入待学清单的原因" },
        priority: { type: "integer", description: "待学优先级 1-10，默认 5" },
        day: { type: "string", description: "查看指定日期学习日志 YYYY-MM-DD" },
        force: { type: "boolean", description: "忽略 7 天冷却强制重新联网" },
      },
    },
  },
];

function isTechnicalQuery(q, category = "") {
  if (category === "tech") return true;
  if (category === "meme" || category === "news") return false;
  return /(github|arxiv|protocol|framework|runtime|compiler|kernel|vector|embedding|sqlite|postgres|redis|docker|k8s|kubernetes|rust|golang|typescript|python|react|vue|electron|cuda|vllm|rag|mcp|llm|agent|transformer|attention|lora|quantiz|api|sdk|cli|rpc|grpc|http|oauth|jwt|协议|架构|原理|源码|算法|框架|引擎|模型|推理|部署|数据库|向量|索引|缓存|并发|性能优化|工作流)/i.test(
    String(q || "")
  );
}

function localIsoNow() {
  const d = new Date();
  const offMin = -d.getTimezoneOffset();
  const sign = offMin >= 0 ? "+" : "-";
  const hh = String(Math.floor(Math.abs(offMin) / 60)).padStart(2, "0");
  const mm = String(Math.abs(offMin) % 60).padStart(2, "0");
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}${sign}${hh}:${mm}`
  );
}

function isInQuietHours(hour, from, to) {
  const f = Number(from);
  const t = Number(to);
  if (!Number.isFinite(f) || !Number.isFinite(t) || f === t) return false;
  if (f < t) return hour >= f && hour < t;
  return hour >= f || hour < t;
}

function parseHm(str) {
  const m = String(str || "").trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return { h, min };
}

class SoulBookWorld {
  constructor(ctx = {}) {
    this.id = "soulbook";
    this.ctx = ctx;
    this.cfg = { ...DEFAULTS, ...(ctx.cfg || ctx.config || {}) };
    this.enabled = this.cfg.enabled !== false;
    const rawDir = String(this.cfg.bookDir || "").trim();
    this.bookDir = rawDir || path.join(ctx.dataDir || process.cwd(), "soulbook");
    this.db = null;
    this.host = null;
    this.started = false;
    this._tickTimer = null;
    this._bootTimer = null;
    this._tickBusy = false;
    this._lastAutoLearnAt = 0;
    this._lastDreamDay = "";
    this._recentFetches = new Map();
    this._activeAutoContext = null;
  }

  start(host = null) {
    if (host) this.host = host;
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
    try {
      const recent = this.db.getLearnLogs({ day: this.db._localDay(), limit: 10 });
      const lastAuto = recent.find((r) => r.trigger === "auto" || r.trigger === "queue");
      if (lastAuto?.createdAt) this._lastAutoLearnAt = lastAuto.createdAt;
    } catch {}
    this.started = true;
    this._armScheduler();
  }

  stop() {
    if (this._bootTimer) {
      clearTimeout(this._bootTimer);
      this._bootTimer = null;
    }
    if (this._tickTimer) {
      clearInterval(this._tickTimer);
      this._tickTimer = null;
    }
    if (this.db) {
      try { this.db.close(); } catch {}
      this.db = null;
    }
    this.host = null;
    this.started = false;
  }

  _armScheduler() {
    if (!this.enabled || !this.cfg.autoLearnEnabled) return;
    if (!this.host || typeof this.host.pushEvent !== "function") return;
    // Wait 2 min after boot before first check, then check every 10 min
    this._bootTimer = setTimeout(() => {
      this._bootTimer = null;
      void this._schedulerTick().catch(() => {});
    }, 2 * 60_000);
    this._bootTimer.unref?.();

    this._tickTimer = setInterval(() => {
      void this._schedulerTick().catch(() => {});
    }, 10 * 60_000);
    this._tickTimer.unref?.();
    this.host?.log?.info?.(
      `SoulBook 主动学习调度已启动（每日上限 ${this.cfg.dailyLearnCap} 次 · 间隔 ${this.cfg.learnGapMinutes}m · 日志 ${this.db?.getLearnLogFile?.() || "LEARN_LOG.md"}）`
    );
  }

  async _isUserChatBusy() {
    try {
      if (!this.host?.store?.range) return false;
      const fromTs = new Date(Date.now() - 3 * 60_000).toISOString();
      const events = await this.host.store.range({ origin: "external", fromTs, limit: 5 });
      return Array.isArray(events) && events.length > 0;
    } catch {
      return false;
    }
  }

  async _schedulerTick() {
    if (!this.started || !this.db || !this.enabled || this._tickBusy) return;
    this._tickBusy = true;
    try {
      const now = new Date();
      const today = this.db._localDay(now.getTime());

      // 1) Nightly self-iteration (0 LLM tokens): dream + refreshPrefix + daily log footer
      const dreamHm = parseHm(this.cfg.autoDreamAt);
      if (dreamHm && this._lastDreamDay !== today) {
        const pastDue =
          now.getHours() > dreamHm.h ||
          (now.getHours() === dreamHm.h && now.getMinutes() >= dreamHm.min);
        if (pastDue) {
          this._lastDreamDay = today;
          try {
            const r = this.db.dream({ decayDays: 45, dryRun: false });
            this.db.refreshPrefix();
            this.db.appendLearnLogNote(
              `夜间自动整理（dream）：归档陈旧噪声 ${r.archivedCount} 条，合并重复 ${r.mergedCount} 条，当前活跃记忆 ${r.activeRemaining} 条，已刷新冻结前缀。`,
              { day: today }
            );
            this.host?.log?.info?.(`SoulBook 夜间自整理完成：active=${r.activeRemaining}`);
          } catch (e) {
            this.host?.log?.warn?.(`SoulBook 夜间整理失败: ${String(e)}`);
          }
        }
      }

      // 2) Auto-learn gate checks (quiet hours / daily cap / min gap / active chat)
      if (!this.cfg.autoLearnEnabled || !this.host?.pushEvent) return;
      if (isInQuietHours(now.getHours(), this.cfg.quietFrom, this.cfg.quietTo)) return;

      const cap = Math.max(0, Math.min(20, Number(this.cfg.dailyLearnCap) || 8));
      if (cap <= 0) return;
      const todayAuto =
        this.db.todayLearnCount({ day: today, trigger: "auto" }) +
        this.db.todayLearnCount({ day: today, trigger: "queue" });
      if (todayAuto >= cap) return;

      const gapMs = Math.max(20, Number(this.cfg.learnGapMinutes) || 90) * 60_000;
      if (this._lastAutoLearnAt && Date.now() - this._lastAutoLearnAt < gapMs) return;

      if (await this._isUserChatBusy()) return;

      await this.runAutoLearnOnce();
    } finally {
      this._tickBusy = false;
    }
  }

  async runAutoLearnOnce({ dryRun = false } = {}) {
    if (!this.db) return { ok: false, reason: "not-started" };
    const proxyUrl = String(this.cfg.proxyUrl || "").trim() || undefined;
    const categories = Array.isArray(this.cfg.learnCategories) && this.cfg.learnCategories.length
      ? this.cfg.learnCategories
      : ["tech", "meme", "news"];

    let topic = "";
    let scope = "auto";
    let category = "tech";
    let queueId = "";
    let trigger = "auto";
    let hint = "";
    let candidateUrl = "";

    const queued = this.db.popNextLearnTopic();
    if (queued) {
      topic = queued.topic;
      scope = queued.scope || "auto";
      category = queued.category || "tech";
      queueId = queued.id;
      trigger = "queue";
      hint = queued.reason || "待学清单任务";
    } else {
      const excludeTopics = this.db.getRecentLearnedTopics({ days: 7, limit: 150 });
      const disc = await discoverTopics({ categories, excludeTopics, limit: 8, timeoutMs: 8000, proxyUrl });
      if (!disc.ok || !disc.picked) {
        return { ok: false, reason: "no-topic-discovered" };
      }
      topic = disc.picked.topic;
      scope = disc.picked.scope || "auto";
      category = disc.picked.category || "tech";
      hint = disc.picked.hint || disc.picked.source || "自主热点发现";
      candidateUrl = disc.picked.url || "";
    }

    const isDeepTech = isTechnicalQuery(topic, category);
    let fetched = isDeepTech
      ? await deepLearnTopic(topic, { scope, maxChars: 3000, timeoutMs: 10000, proxyUrl, extraUrl: candidateUrl })
      : await learnTopic(topic, { scope, maxChars: 920, timeoutMs: 8000, proxyUrl });
    let usedUrl = "";
    if ((!fetched.ok || !fetched.text) && candidateUrl) {
      const urlRes = await fetchPublicUrl(candidateUrl, { maxChars: isDeepTech ? 2400 : 920, timeoutMs: 9000, proxyUrl });
      if (urlRes.ok && urlRes.text) {
        fetched = {
          ok: true,
          query: topic,
          sourcesUsed: [hint || "WebURL"],
          urls: [candidateUrl],
          text: urlRes.text,
          elapsedMs: urlRes.elapsedMs,
        };
        usedUrl = candidateUrl;
      }
    }

    if (!fetched.ok || !fetched.text) {
      if (queueId) this.db.completeLearnQueue(queueId, { status: "skipped" });
      this.db.recordLearnHistory({
        topic,
        trigger,
        category,
        sources: [],
        status: "empty",
        writeFile: false,
      });
      return { ok: false, reason: "empty-fetch", topic };
    }

    this._lastAutoLearnAt = Date.now();
    const ctxRecord = {
      topic,
      category,
      sources: fetched.sourcesUsed || [],
      queueId,
      trigger,
      url: usedUrl || candidateUrl || fetched.urls?.[0] || "",
      deep: isDeepTech,
      at: Date.now(),
    };
    this._recentFetches.set(this.db._normalizeTopic(topic), ctxRecord);
    this._activeAutoContext = ctxRecord;

    const targetChapter = category === "meme" ? "03-memes" : "04-knowledge";
    const shareRule = this.cfg.shareInteresting
      ? "默认静默入库后直接结束本轮，不打扰爸爸；只有你真觉得特别好玩、实用或爸爸一定会感兴趣时，才顺口跟他说一句。"
      : "静默入库后直接结束本轮，不要主动发消息打扰。";

    const existingWiki = isDeepTech ? this.db.readWiki(topic, { maxChars: 500 }) : null;
    const wikiUpdateHint = existingWiki?.ok
      ? `（注意：你已有旧手册 wiki/${existingWiki.slug}.md (v${existingWiki.revision})，请传 wikiSlug="${existingWiki.slug}", wikiMode="append" 做增量迭代补充，重点写新变化/新用法/新踩坑）`
      : "";

    const card = isDeepTech
      ? [
          `【深度技术充电 · ${trigger === "queue" ? "清理待学清单" : "攻克前沿技术"}】`,
          `主题：${topic}（方向：tech · 线索：${hint}）${wikiUpdateHint}`,
          `已后台二跳抓好深度资料（来源：${(fetched.sourcesUsed || []).join("、") || "公开技术文档"}）：`,
          "",
          fetched.text,
          "",
          `任务（单轮吃透，L1 索引 + L2 深度手册双层沉淀）：`,
          `1. 提炼 L1 索引 fact（1~2句本质总结，≤160字，用于平时秒搜不爆上下文）；`,
          `2. 编写 L2 深度技术手册 deepNote（600~1500字 Markdown，绝不照抄原文，必须按工程视角写透 4 段：## 核心原理与架构 / ## 关键用法与代码示例 / ## 适用场景与对比 / ## 常见坑点与实践）；`,
          `3. 调 soulbook_write(op="write", chapter="04-knowledge", title="简短技术名", fact="L1精炼总结", deepNote="完整L2技术手册", tags=[...], learnTopic="${topic.replace(/"/g, "'")}", category="tech"${existingWiki?.ok ? `, wikiSlug="${existingWiki.slug}", wikiMode="append"` : ""}) 落库；`,
          `4. 若资料空泛学不到干货就直接跳过。${shareRule}`,
        ].join("\n")
      : [
          `【自主充电时间 · ${trigger === "queue" ? "清理待学清单" : "探索新知"}】`,
          `主题：${topic}（方向：${category} · 线索：${hint}）`,
          `已帮你后台抓好浓缩资料（来源：${(fetched.sourcesUsed || []).join("、") || "公开网络"}）：`,
          "",
          fetched.text,
          "",
          `任务（单轮完成，省 Token）：`,
          `1. 用自己的大白话提炼成 1~3 句真正有用的干货（≤180字，绝不粘贴原文）；`,
          `2. 调 soulbook_write(op="write", chapter="${targetChapter}", title="简短标题", fact="提炼后的干货", tags=[...], learnTopic="${topic.replace(/"/g, "'")}", category="${category}") 记入知识库并自动写入学习日志；`,
          `3. 若觉得没营养/看不懂，直接跳过结束本轮。${shareRule}`,
        ].join("\n");

    if (dryRun || !this.host?.pushEvent) {
      return { ok: true, dryRun: true, deep: isDeepTech, topic, category, sources: fetched.sourcesUsed, card };
    }

    await this.host.pushEvent(
      {
        type: "soulbook.autolearn",
        ts: localIsoNow(),
        source: this.id,
        origin: "internal",
        text: card,
        senderKey: this.id,
        meta: { topic, category, deep: isDeepTech, queueId, trigger, sources: fetched.sourcesUsed },
      },
      { trigger: "flush" }
    );
    this.host?.log?.info?.(`SoulBook 触发${isDeepTech ? "深度技术" : "轻量"}自主学习：${topic} [${category}]`);
    return { ok: true, pushed: true, deep: isDeepTech, topic, category, sources: fetched.sourcesUsed };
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

  _formatLearnLogs(day = "", limit = 15) {
    const targetDay = day || this.db._localDay();
    const list = this.db.getLearnLogs({ day: targetDay, limit, status: "learned" });
    const logPath = this.db.getLearnLogFile();
    if (!list.length) {
      return `【${targetDay} 学习日志】今天暂时还没有入库的新知识。\n日志文件：${logPath}`;
    }
    const lines = list.map((it) => {
      const src = it.sources?.length ? ` [${it.sources.join("/")}]` : "";
      const ch = it.chapter ? ` (${it.chapter})` : "";
      return `- ${it.time} ${it.title || it.topic}${ch}${src}：${it.summary || ""}`;
    });
    return `【${targetDay} 学习日志 · 共 ${list.length} 条】\n${lines.join("\n")}\n日志文件：${logPath}`;
  }

  _lookup({ op = "route", query, slug, chapter, section, day, force } = {}) {
    const db = this.db;
    if (op === "deep") {
      const target = String(slug || query || "").trim();
      if (!target) return "请提供要深读的技术手册 slug 或 query。";
      const r = db.readWiki(target, { maxChars: 2800 });
      if (!r.ok) return r.message || `未找到「${target}」的深度技术手册。`;
      return `${r.content}\n[L2 技术手册 wiki/${r.slug}.md · v${r.revision} · ${r.chars}字]`;
    }
    if (op === "route") {
      const r = db.route(query, { force: !!force });
      if (!r || !r.hit) {
        return r?.reason === "casual"
          ? `闲聊跳过查库（${r.ms ?? 0}ms）。`
          : `专属库里暂无相关记录（${r?.ms ?? 0}ms）。`;
      }
      const lines = (r.items || []).map((it) => {
        const w = db.findWikiForEntry(it.id, it.title);
        const wTag = w ? ` [含深度手册 wiki:${w.slug} v${w.revision}，需细节可调 soulbook_lookup(op="deep", slug="${w.slug}")]` : "";
        return `- [${it.chapter}] ${it.title ? `${it.title}：` : ""}${it.fact} (L${it.level})${wTag}`;
      });
      return `${lines.join("\n")}\n[SQLite FTS5 ${r.ms ?? 0}ms]`;
    }
    if (op === "chapter") {
      const r = db.readChapter(chapter);
      const list = Array.isArray(r) ? r : (Array.isArray(r?.entries) ? r.entries : []);
      if (list.length) {
        const title = r?.chapter?.title ? `【${chapter} · ${r.chapter.title}】\n` : `【${chapter}】\n`;
        return title + list.map((it) => {
          const w = db.findWikiForEntry(it.id, it.title);
          const wTag = w ? ` [wiki:${w.slug} v${w.revision}]` : "";
          return `- ${it.title ? `${it.title}：` : ""}${it.fact} (L${it.level})${wTag}`;
        }).join("\n");
      }
      return `章节「${chapter ?? "（空）"}」暂无记录。`;
    }
    if (op === "view") {
      const sec = section || "summary";
      if (sec === "wiki") {
        const list = db.listWikis({ limit: 30 });
        if (!list.length) return `还没有 L2 深度技术手册（目录：${db.getWikiDir()}）。`;
        return `L2 深度技术手册（共 ${list.length} 篇，目录：${db.getWikiDir()}）：\n` +
          list.map((w) => `- \`${w.slug}\` · **${w.title}** (v${w.revision} · ${w.chars}字 · ${w.updatedDay})：${w.summary}`).join("\n");
      }
      if (sec === "learn_log") {
        return this._formatLearnLogs(day || "", 20);
      }
      if (sec === "learn_queue") {
        const q = db.listLearnQueue({ status: "pending", limit: 20 });
        if (!q.length) return "待学清单目前是空的。";
        return `待学清单（共 ${q.length} 条）：\n` +
          q.map((it, i) => `${i + 1}. [P${it.priority}/${it.category}] ${it.topic}${it.reason ? ` — ${it.reason}` : ""}`).join("\n");
      }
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
      const lr = st.learn || {};
      return `${r.prefix || db.getFrozenPrefix()}\n数据库：${st.dbPath}（活跃记忆 ${st.entries?.active ?? 0} 条，深度技术手册 ${lr.wikiCount ?? 0} 篇，今日自学 ${lr.todayLearned ?? 0} 条，待学 ${lr.pendingQueue ?? 0} 条，快照 ${st.snapshots ?? 0} 个）`;
    }
    return `未知查询操作：${op}`;
  }

  _matchRecentFetch(chapter, title, learnTopicName) {
    const now = Date.now();
    for (const [k, v] of this._recentFetches.entries()) {
      if (now - v.at > 30 * 60_000) this._recentFetches.delete(k);
    }
    if (learnTopicName) {
      const k = this.db._normalizeTopic(learnTopicName);
      if (this._recentFetches.has(k)) return this._recentFetches.get(k);
    }
    if (title) {
      const tk = this.db._normalizeTopic(title);
      for (const [k, v] of this._recentFetches.entries()) {
        if (k === tk || (k.length >= 3 && tk.includes(k)) || (tk.length >= 3 && k.includes(tk))) {
          return v;
        }
      }
    }
    if (
      (chapter === "04-knowledge" || chapter === "03-memes") &&
      this._activeAutoContext &&
      now - this._activeAutoContext.at < 15 * 60_000
    ) {
      return this._activeAutoContext;
    }
    return null;
  }

  _write(a = {}) {
    const db = this.db;
    const { op } = a;
    if (op === "write") {
      const chapter = a.chapter || "02-prefs";
      const fact = String(a.fact || "").trim();
      const title = String(a.title || "").trim();
      const deepNote = String(a.deepNote || "").trim();

      if ((chapter === "04-knowledge" || chapter === "03-memes") && !a.force) {
        if (/【(以上为原始查得资料|BaiduBaike|Bilibili|Wikipedia|HackerNews|GitHub|BingCN|arXiv|Reddit|X\(Public\)|HN技术长文|原始技术链接)/.test(fact)) {
          return "写入被拒：fact 是 L1 精炼索引，请勿直接粘贴联网原始材料，请提炼成 1~3 句大白话干货。";
        }
        if (fact.length > 260) {
          return `写入被拒：L1 索引 fact 偏长（当前 ${fact.length} 字，上限 260 字），请精简成 1~2 句核心本质；详细技术原理/代码示例请放到 deepNote 字段写入 L2 深度技术手册。`;
        }
      }

      if (deepNote && !a.force) {
        if (/【(以上为原始查得资料|BaiduBaike|Bilibili|Wikipedia|HackerNews|GitHub\(|BingCN|arXiv\(Deep\)|HN技术长文|原始技术链接)/.test(deepNote)) {
          return "写入被拒：deepNote 不能直接粘贴原始抓取段落，请按自己的工程理解整理成结构化技术手册。";
        }
        if (deepNote.length < 180) {
          return `写入被拒：deepNote 内容过短（仅 ${deepNote.length} 字），技术手册请至少写清核心原理、用法示例与实践要点（建议 600~1500 字）。`;
        }
        if (deepNote.length > 3600) {
          return `写入被拒：deepNote 过长（${deepNote.length} 字，上限 3600 字），请去噪提炼为高密度技术手册。`;
        }
      }

      const fetchCtx = this._matchRecentFetch(chapter, title, a.learnTopic);
      const isLearned = Boolean(a.learnTopic || fetchCtx || deepNote || (Array.isArray(a.sources) && a.sources.length));
      const r = db.write({
        chapter,
        title,
        fact,
        tags: Array.isArray(a.tags) ? a.tags : [],
        delta: a.delta ?? 1,
        replaces: a.replaces || "",
        source: isLearned ? "web-learn" : "manual",
      });

      let wikiRes = null;
      const usedTopic = String(a.learnTopic || fetchCtx?.topic || title || fact.slice(0, 24)).trim();
      const usedSources = Array.isArray(a.sources) && a.sources.length
        ? a.sources
        : (fetchCtx?.sources || []);
      const entryId = r?.entry?.id || "";

      if (r?.ok && deepNote) {
        wikiRes = db.writeWiki({
          slug: a.wikiSlug || title || usedTopic,
          title: title || usedTopic,
          summary: fact,
          content: deepNote,
          tags: Array.isArray(a.tags) ? a.tags : [],
          sources: usedSources,
          entryId,
          mode: a.wikiMode === "append" ? "append" : "upsert",
        });
      }

      let logNote = "";
      if (r?.ok && (isLearned || chapter === "04-knowledge" || chapter === "03-memes")) {
        const usedCategory = a.category || fetchCtx?.category || (chapter === "03-memes" ? "meme" : "tech");
        const usedTrigger = fetchCtx?.trigger || "chat";

        if (fetchCtx?.queueId) {
          db.completeLearnQueue(fetchCtx.queueId, { status: "done", entryId });
        } else if (usedTopic) {
          db.completeLearnQueue(usedTopic, { status: "done", entryId });
        }

        const hist = db.recordLearnHistory({
          topic: usedTopic,
          trigger: usedTrigger,
          category: usedCategory,
          sources: usedSources,
          chapter,
          title: title || usedTopic,
          summary: fact,
          url: fetchCtx?.url || "",
          entryId,
          status: "learned",
          writeFile: true,
          wikiSlug: wikiRes?.ok ? wikiRes.slug : "",
          wikiChars: wikiRes?.ok ? wikiRes.chars : 0,
          wikiRev: wikiRes?.ok ? wikiRes.revision : 0,
        });
        if (fetchCtx) {
          this._recentFetches.delete(db._normalizeTopic(fetchCtx.topic));
          if (this._activeAutoContext === fetchCtx) this._activeAutoContext = null;
        }
        if (wikiRes?.ok) {
          logNote = `（已生成 L2 深度技术手册 wiki/${wikiRes.slug}.md v${wikiRes.revision}·${wikiRes.chars}字，并写入 LEARN_LOG.md）`;
        } else if (hist?.logFile) {
          logNote = `（已记入 LEARN_LOG.md）`;
        }
      }

      return `${r?.message || `已写入（${r?.kind ?? "ok"}）`}${logNote}`;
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
      if (!a.dryRun) db.refreshPrefix();
      return `梦境整理完成：归档陈旧噪声 ${r.archivedCount} 条，合并重复 ${r.mergedCount} 条，剩余活跃记忆 ${r.activeRemaining} 条。`;
    }
    if (op === "rollback") {
      const r = db.rollback(a.snapshotId || "");
      return r?.message || "已回滚性格快照。";
    }
    return `未知写入操作：${op}`;
  }

  async _learn({ op = "search", query, url, scope = "auto", depth = "auto", category = "", reason = "", priority = 5, day = "", force = false } = {}) {
    const db = this.db;
    const proxyUrl = String(this.cfg.proxyUrl || "").trim() || undefined;

    if (op === "log") {
      return this._formatLearnLogs(day || "", 20);
    }
    if (op === "auto_now") {
      const r = await this.runAutoLearnOnce({ dryRun: !this.host?.pushEvent });
      if (!r?.ok) return `本次自主学习未触发：${r?.reason || "无可用主题"}`;
      if (r.pushed) return `已触发一次后台${r.deep ? "深度技术" : ""}自主学习（主题：${r.topic}，来源：${(r.sources || []).join("、")}），稍等几秒就会自动消化入库并写入 LEARN_LOG.md。`;
      return r.card || `已预热主题「${r.topic}」，请消化后调 soulbook_write 入库。`;
    }
    if (op === "queue_add") {
      const topic = String(query || "").trim();
      if (!topic) return "请提供要加入待学清单的 query（主题）。";
      const cat = category || (isTechnicalQuery(topic) ? "tech" : "general");
      const r = db.enqueueLearn({ topic, reason, scope, category: cat, priority, force });
      return r.message || "已处理待学清单。";
    }
    if (op === "queue_list") {
      const list = db.listLearnQueue({ status: "pending", limit: 20 });
      if (!list.length) return "待学清单目前是空的。";
      return `待学清单（${list.length} 条）：\n` +
        list.map((it, i) => `${i + 1}. [P${it.priority}/${it.category}] ${it.topic}${it.reason ? ` — ${it.reason}` : ""}`).join("\n");
    }
    if (op === "discover") {
      const excludeTopics = db.getRecentLearnedTopics({ days: 7, limit: 150 });
      const cats = category && ["tech", "meme", "news"].includes(category) ? [category] : (this.cfg.learnCategories || ["tech", "meme", "news"]);
      const res = await discoverTopics({ categories: cats, excludeTopics, limit: 6, timeoutMs: 8000, proxyUrl });
      if (!res.ok || !res.candidates.length) return "暂时没拉到新的热榜主题，稍后再试。";
      return `刚发现的新鲜主题（来源：${res.sourcesUsed.join("、")}）：\n` +
        res.candidates.map((c, i) => `${i + 1}. [${c.category}/${c.source}] ${c.topic}${c.hint ? `（${c.hint}）` : ""}`).join("\n") +
        `\n挑一个想学的调 soulbook_learn(query="...", depth="deep"|"quick") 细看，或用 op="queue_add" 存进待学清单。`;
    }

    if (url) {
      const fetched = await fetchPublicUrl(url, { maxChars: 2200, timeoutMs: 10000, proxyUrl });
      if (!fetched?.ok || !fetched?.text) return `抓取失败：${url}（${fetched?.error || "不可达"}）`;
      let hostLabel = "WebURL";
      try { hostLabel = new URL(url).hostname; } catch {}
      const label = query || hostLabel;
      this._recentFetches.set(db._normalizeTopic(label), {
        topic: label,
        category: category || "tech",
        sources: [hostLabel],
        queueId: "",
        trigger: "url",
        url,
        deep: true,
        at: Date.now(),
      });
      return fetched.text;
    }

    if (!query) return "请提供 query 或 url。";

    const useDeep = depth === "deep" || (depth !== "quick" && isTechnicalQuery(query, category));

    if (!force) {
      const existing = db.route(query, { force: true, maxItems: 3 });
      const hitItems = (existing?.items || []).filter((it) => it.chapter === "04-knowledge" || it.chapter === "03-memes");
      if (existing?.hit && hitItems.length) {
        const hitLines = hitItems.map((it) => {
          const w = db.findWikiForEntry(it.id, it.title);
          const wHint = w ? ` [含深度手册 wiki:${w.slug} v${w.revision}，调 soulbook_lookup(op="deep", slug="${w.slug}") 可看全文]` : "";
          return `- [${it.chapter}] ${it.title}：${it.fact}${wHint}`;
        }).join("\n");
        return `知识库里已经学过相关内容（如需深挖更新请传 force=true）：\n${hitLines}`;
      }
    }

    const res = useDeep
      ? await deepLearnTopic(query, { scope, maxChars: 3000, timeoutMs: 10000, proxyUrl })
      : await learnTopic(query, { scope, maxChars: 980, timeoutMs: 8000, proxyUrl });

    if (!res?.ok || !res?.text) {
      return `未查到关于「${query}」的公开资料（可换更简短的关键词，或加 op="queue_add" 稍后再试）。`;
    }

    this._recentFetches.set(db._normalizeTopic(query), {
      topic: query,
      category: category || (useDeep ? "tech" : "general"),
      sources: res.sourcesUsed || [],
      queueId: "",
      trigger: "chat",
      url: res.urls?.[0] || "",
      deep: useDeep,
      at: Date.now(),
    });

    if (useDeep) {
      return `${res.text}\n\n【深度技术资料 · 来源：${(res.sourcesUsed || []).join("、")} · 请按工程视角消化，调用 soulbook_write 同时写入 fact(L1精炼总结<=160字) 和 deepNote(L2深度技术手册600~1500字，含核心原理/用法代码示例/场景对比/踩坑)，并带上 learnTopic="${query}"】`;
    }
    return `${res.text}\n\n【来源：${(res.sourcesUsed || []).join("、")} · 原始素材未入库，请提炼成 1~3 句干货调用 soulbook_write 写入 04-knowledge 或 03-memes，并带上 learnTopic="${query}"】`;
  }

  webUi() {
    let activeEntries = 0;
    let snapshots = 0;
    let todayLearned = 0;
    let pendingQueue = 0;
    let wikiCount = 0;
    let t = { clingy: 62, cute: 65, snark: 45 };
    try {
      const s = this.db?.stats?.();
      if (s) {
        activeEntries = s.entries?.active ?? 0;
        snapshots = s.snapshots ?? 0;
        todayLearned = s.learn?.todayLearned ?? 0;
        pendingQueue = s.learn?.pendingQueue ?? 0;
        wikiCount = s.learn?.wikiCount ?? 0;
      }
    } catch {}
    try {
      const tr = this.db?.view?.("traits");
      if (tr) t = { clingy: tr.clingy ?? 62, cute: tr.cute ?? 65, snark: tr.snark ?? 45 };
    } catch {}
    const cap = Number(this.cfg.dailyLearnCap) || 8;
    return {
      label: "专属记忆之书 SoulBook",
      lamps: [
        {
          label: "SQLite 引擎",
          state: this.enabled ? "online" : "offline",
          hint: "单文件 FTS5 亚毫秒索引 · L1/L2 双层知识库 · 冻结前缀保缓存",
        },
        {
          label: "主动学习",
          state: this.enabled && this.cfg.autoLearnEnabled ? "online" : "offline",
          hint: `每日上限 ${cap} 次 · 间隔 ${this.cfg.learnGapMinutes}m · 日志 LEARN_LOG.md${this._lastAutoLearnAt ? ` · 上次 ${this.db?._localHm?.(this._lastAutoLearnAt)}` : ""}`,
        },
      ],
      badges: [
        { label: "记忆条目", value: `${activeEntries}条`, tone: "plain" },
        { label: "技术手册", value: `${wikiCount}篇`, tone: wikiCount > 0 ? "on" : "plain" },
        { label: "今日自学", value: `${todayLearned}/${cap}条`, tone: todayLearned > 0 ? "on" : "plain" },
        { label: "待学队列", value: `${pendingQueue}条`, tone: pendingQueue > 0 ? "on" : "plain" },
        { label: "性格演化", value: `${snapshots}次`, tone: "plain" },
        { label: "当前性格", value: `黏人${t.clingy} 撒娇${t.cute} 吐槽${t.snark}`, tone: "on" },
      ],
      promptDocs: [
        {
          key: "worlds.soulbook.envPrompt",
          title: "SoulBook · 记忆与深度自学铁律",
          description: "控制按需查书、技术深读 L1/L2 双层沉淀、不爆上下文的规则。",
          path: ENV_PROMPT_FILE,
          role: "envPrompt",
          vars: [
            { name: "soulbook.prefix", description: "冻结 L0 极短性格与目录前缀（≤260字，保 KV Cache）。" },
          ],
        },
      ],
    };
  }
}

export default {
  id: "soulbook",
  label: "专属记忆之书 SoulBook",
  defaults: () => ({ ...DEFAULTS }),
  create: (ctx = {}) => new SoulBookWorld(ctx),
  describe: {
    tools: TOOL_SPECS,
    events: [
      {
        type: "soulbook.autolearn",
        description: {
          zh: "后台零 Token 抓取好浓缩资料后，唤醒伴侣单轮消化入库并写入每日学习日志。",
          en: "Wakes the companion with pre-fetched condensed material for single-turn distillation into SoulBook.",
        },
      },
    ],
  },
};
