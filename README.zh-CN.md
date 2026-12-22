<div align="center">

<img src="assets/banner.svg" alt="SoulBook — 一份便携单文件，承载所有 AI 的记忆与性格" width="100%" />

<br />

[![CI](https://github.com/CuteGirlAs/SoulBook/actions/workflows/ci.yml/badge.svg)](https://github.com/CuteGirlAs/SoulBook/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522.5.0-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/%E5%A4%96%E9%83%A8%E4%BE%9D%E8%B5%96-0-0ea5e9?style=flat-square)](package.json)
[![MCP](https://img.shields.io/badge/MCP-2024--11--05-8b5cf6?style=flat-square)](src/mcp.mjs)
[![OpenAPI](https://img.shields.io/badge/OpenAPI-3.1-ec4899?style=flat-square)](openapi.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-f59e0b?style=flat-square)](LICENSE)

<h3>把你所有 AI 的记忆、知识与演化性格，装进电脑里唯一一个可随身带走的文件（<code>soulbook.db</code>）。</h3>

<p>
  30 秒导入 ChatGPT / Claude / 微信历史聊天记录，无缝接入 <b>Claude Code</b>、<b>Cursor</b>、<b>Codex</b>、<b>Antigravity</b> 或任意 AI 伴侣——<b>零外部依赖、零 Docker、冻结 L0 前缀对大模型提示词缓存友好。</b>
</p>

<p>
  <a href="README.md">English</a> ·
  <b>简体中文</b> ·
  <a href="INSTALL_FOR_AI.md">AI 一键部署指令</a> ·
  <a href="SPEC.md">开放规范</a> ·
  <a href="openapi.json">OpenAPI 3.1</a>
</p>

</div>

---

## 10 秒看懂为什么爽

```text
[AI 软件 A — 例如桌面伴侣 / Claude Code]
你：“我最近戒咖啡了，现在只喝无糖乌龙茶。”
  └─► soulbook.db 原子更新（旧习惯“爱喝冰美式”自动标为过期，0 缓存破坏）

[AI 软件 B — 例如 Cursor / Antigravity，共用同一个 soulbook.db]
你：“晚上熬夜提神推荐点饮料？”                      # 整句话不带“茶”也不带“咖啡”！
  └─► SoulBook 自动召回（1.8 ms）：
      ✓ [02-prefs] 戒了咖啡，现在喝无糖乌龙茶（以前爱喝冰美式）。
```

> 换电脑、换模型、换软件？只要把这一个 **`soulbook.db`** 拷过去，它依然是懂你的那个它。

---

## 为什么做 SoulBook？（诚实对比）

| 能力维度 | 散装 Markdown 文件 | 重型向量方案（Mem0 / Zep） | **SoulBook** |
| :--- | :--- | :--- | :--- |
| **安装与依赖** | 无 | 要装 Docker / 向量库 / 云端 Key | **0 外部依赖**（Node 22.5+ 内置 SQLite+FTS5） |
| **可迁移性** | 一堆零散 `.md` | 依赖库服务迁移麻烦 | **唯一单文件 `soulbook.db`**，U 盘拷走即用 |
| **提示词前缀稳定** | 每次改写就破坏缓存 | 视实现而定 | **冻结 ~68 字 L0 前缀**（实测会话中 0 次变动） |
| **日常闲聊开销** | 照样读或塞提示词 | 还要调向量接口花钱耗时 | **进程内零查库门控**（`route()` 微基准 ~0.005ms，0 注入 Token） |
| **换说法搜记忆** | 只能死字面匹配 | 强依赖外部向量模型 | **内置双语概念桥接 + 可选本地 Ollama / 云端混合向量检索** |
| **老记忆搬家** | 手动复制粘贴 | 自己写脚本 | **内置 ChatGPT / Claude / 微信 / JSONL / 文本万能导入** |
| **性格养成** | 写死的人设提示词 | 无 | **可切换预设（通用助手 / 极客搭档 / 桌面伴侣）+ 限幅防跑偏 + 后悔药回滚** |
| **防 AI 忘了查书** | 全靠提示词祈祷 | 需改代码接入 | **开箱即用 `SessionStart` / `UserPromptSubmit` 自动触发钩子** |

---

## 整体架构

```mermaid
flowchart LR
  H["ChatGPT · Claude · 微信 · 文本"] -->|"soulbook import"| DB[("soulbook.db\nSQLite WAL + FTS5 + 可选 Float32 向量")]
  W["免 Key 国内外联网自学"] -->|"soulbook learn"| DB
  DB -->|"进程内闲聊门控\n+ FTS5 / 概念桥接 / 混合向量"| I1["UNIX --json CLI & SKILL.md"]
  DB --> I2["标准 MCP 服务 (soulbook-mcp)"]
  DB --> I3["OpenAPI 3.1 HTTP (soulbook serve)"]
  DB --> I4["零感自动召回钩子 (Hooks)"]
  I1 & I2 & I3 & I4 --> A["Claude Code · Cursor · Codex · Antigravity · Coopanion"]
```

---

## 30 秒极速上手

> **唯一环境要求：** Node.js `>= 22.5.0`（使用内置 `node:sqlite`，**不需要** `npm install` 任何第三方包）。

### 方式一：直接把仓库链接甩给你的 AI（最省心）
把本仓库地址发给 **Claude Code / Cursor / Codex / Antigravity**，对它说一句：
> “按 `https://github.com/CuteGirlAs/SoulBook` 里的 `INSTALL_FOR_AI.md` 帮我把 SoulBook 部署好并完成体检。”

### 方式二：3 秒试玩或本地一键装好
```bash
git clone https://github.com/CuteGirlAs/SoulBook.git
cd SoulBook
node bin/soulbook.mjs demo                               # 3 秒零配置体验（临时库，用完自动清理）
node bin/soulbook.mjs setup --dir ~/.soulbook --preset assistant
node bin/soulbook.mjs doctor --dir ~/.soulbook
```
*(可选：在 `SoulBook/` 目录运行一次 `npm link`，即可全局直接使用 `soulbook` 和 `soulbook-mcp`。)*

---

## 四大核心用法

### 1. 把 ChatGPT / Claude / 微信养了半年的记忆收归本地
```bash
# 零额外 API Key：自动切块交给当前 AI 提炼，再一键灌入数据库
node bin/soulbook.mjs import ./conversations.json --mode plan --json
cat distilled.json | node bin/soulbook.mjs ingest --stdin --dir ~/.soulbook --json

# 或配置任意兼容接口（DEEPSEEK_API_KEY / OPENAI_API_KEY）全自动提炼入库
node bin/soulbook.mjs import ./conversations.json --mode ai --dir ~/.soulbook --json
```

### 2. 完整记忆增删改查 + 冲突覆盖 + 做梦遗忘
```bash
# 写入新偏好，自动把旧习惯标记过期（不留矛盾）
node bin/soulbook.mjs write --chapter 02-prefs --title "饮品" \
  --fact "戒了咖啡，现在只喝无糖乌龙茶" \
  --replaces "咖啡" --dir ~/.soulbook --json

# 极速查记忆（字面 & 换说法都支持）
node bin/soulbook.mjs route "晚上熬夜提神推荐点饮料" --dir ~/.soulbook

# 查看记忆清单 & 按编号精准遗忘（默认归档；--hard 删行；--purge 覆写正文并执行 VACUUM 与 WAL 清理）
node bin/soulbook.mjs list --dir ~/.soulbook
node bin/soulbook.mjs forget <条目ID> --dir ~/.soulbook
node bin/soulbook.mjs forget <条目ID> --purge --dir ~/.soulbook

# 定期做梦整理：自动合并重复记忆、淡忘过时琐事
node bin/soulbook.mjs dream --decay-days 45 --dir ~/.soulbook
```

### 3. 可选开启“混合语义向量检索”（默认完全不需要 Ollama）
默认 0 依赖开箱即用。如果你想连**极冷门、一字不重合**的跨领域语义都能搜到，只需配一行本机 **Ollama** 或任意云端 Embedding 接口，向量直接存入**同一个 `soulbook.db`**，断网自动优雅降级绝不报错：

```bash
# 示例：使用本机 Ollama（也可换任意在线 OpenAI 兼容接口 SOULBOOK_EMBED_URL）
export OLLAMA_EMBED_MODEL=nomic-embed-text
node bin/soulbook.mjs embed --dir ~/.soulbook
node bin/soulbook.mjs route "宠物毛孩子叫啥" --dir ~/.soulbook --hybrid
```

### 4. 可切换性格预设 + 三套工业标准接口 + 自动钩子
- **性格预设**：`assistant`（默认通用助手）、`engineer`（极客编程搭档）、`companion`（伴侣/桌宠），随时 `soulbook preset <名称>` 切换，单次微调限幅 `±8`，随时 `soulbook rollback` 一键撤回。
- **零感自动钩子**：[`hooks/session-start.mjs`](hooks/session-start.mjs)（开场自动载入冻结人设）与 [`hooks/prompt-recall.mjs`](hooks/prompt-recall.mjs)（闲聊 0 字输出，正事自动召回）。
- **标准 MCP 服务**：`node /绝对路径/SoulBook/bin/soulbook-mcp.mjs --dir ~/.soulbook`。
- **标准本地 HTTP 服务（OpenAPI 3.1）**：`node bin/soulbook.mjs serve --dir ~/.soulbook --port 3847 --token 你的密钥`。
- **Coopanion 桌宠适配层**：现成的薄适配包在 [`adapters/coopanion`](adapters/coopanion/package.json)，与所有其他 AI 工具共用同一个 `soulbook.db`。

<details>
<summary><b>点击展开：完整 CLI 命令速查表</b></summary>

```bash
soulbook setup [--dir <path>] [--preset assistant|engineer|companion] [--target auto|claude|cursor|codex|antigravity|all] [--no-hooks]
soulbook uninstall [--target all|claude|cursor|codex|antigravity] [--dry-run]
soulbook doctor [--dir <path>] [--json]
soulbook init [--dir <path>] [--preset assistant|engineer|companion]
soulbook preset [assistant|engineer|companion]
soulbook prefix [--refresh] [--json]
soulbook route "<query>" [--top 3] [--force] [--hybrid] [--json]
soulbook embed [--force] [--json]
soulbook write --chapter <ch> --fact "<text>" [--title "..."] [--tags "a,b"] [--replaces "..."] [--delta 1] [--json]
soulbook list [--chapter <ch>] [--level 1|2|3] [--limit 50] [--json]
soulbook forget <id> [--hard] [--json]
soulbook tune --set humor=+5,concise=+3 [--allow-custom] [--reason "..."] [--json]
soulbook rollback [snapshotId] [--json]
soulbook dream [--decay-days 45] [--dry-run] [--json]
soulbook import <file-or-dir> [--format auto|chatgpt|claude|wechat|jsonl|text] [--mode ai|plan|heuristic] [--dry-run] [--json]
soulbook ingest --stdin [--json]
soulbook learn "<query>" [--scope auto|cn|global] [--json]
soulbook export [--format json|md] [--out <file>]
soulbook mcp [--dir <path>]
soulbook serve [--port 3847] [--host 127.0.0.1] [--token <secret>]
```

</details>

---

## 真实可复现压测（`npm run bench`）

测试负载：**10,000 条互不重复记忆 · 200 轮对话（70% 闲聊 / 30% 精准查书）· 会话中途写入 20 次。**  
1 万条真实记忆单文件体积：**11.6 MB**。

| 指标 | 传统全量塞上下文 | **SoulBook（SQLite+FTS5）** |
| :--- | ---: | ---: |
| 开场冻结前缀长度 | 584,446 字 | **68 字** |
| 会话中途前缀变动次数（实测） | 20 次 | **0 次** |
| 进程内 L0 前缀稳定率（实测） | 90.0% | **100.0%** |
| 进程内闲聊零查库跳过率 | 0.0% | **100.0%** |
| 进程内 `route()` 闲聊门控平均耗时 | — | **~0.005 毫秒** |
| 1 万条精准查书进程内平均耗时 | — | **~23.7 毫秒** |
| 目标记忆召回命中率 | — | **100.0%** |
| 按字符公式估算的未缓存提示词缩减率 | — | **~99.69%** |

*(注：以上耗时为进程内 `SoulBookDB` 微基准，不含 CLI/钩子子进程启动时间；稳定率与字符缩减率由程序内字符长度推算，非大模型供应商账单实测。)*

任意 Windows / macOS / Linux 新电脑 10 秒复现验收：
```bash
npm test       # 完整自动化回归、安全与并发测试套
npm run bench  # 1 万条真实数据进程内微基准
```

---

## 开源协议
[MIT](LICENSE)
