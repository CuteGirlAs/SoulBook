<div align="center">

# SoulBook（灵魂之书）

**把你所有 AI 的记忆、知识与演化性格，装进电脑里唯一一个可随身带走的文件（`soulbook.db`）。**

30 秒导入 ChatGPT / Claude / 微信历史聊天记录，无缝接入 Claude Code、Cursor、Codex、Antigravity 或任意桌面 AI 伴侣——**零外部依赖、零 Docker、100% 保住大模型缓存省 Token。**

[English](README.md) · [简体中文](README.zh-CN.md) · [AI 一键部署指令](INSTALL_FOR_AI.md) · [开放规范](SPEC.md) · [OpenAPI 3.1](openapi.json)

</div>

---

## 10 秒看懂为什么爽

1. **在 AI 软件 A**（比如你的桌面伴侣或 Claude Code）里随口说一句：
   > “我最近戒咖啡了，现在只喝无糖乌龙茶。”
2. **切到完全不同的 AI 软件 B**（比如 Cursor 或 Antigravity，连着同一个 `soulbook.db`），**换一种完全不带“茶/咖啡”字眼的说法**问它：
   > “晚上熬夜提神推荐点饮料？”
3. **不到 2 毫秒精准命中**——既不用把整本历史塞进上下文狂烧 Token，也不会破坏大模型前缀缓存：
   > `✓ [02-prefs] 戒了咖啡，现在喝无糖乌龙茶（以前爱喝冰美式）。`

换电脑、换模型、换软件？只要把这一个 **`soulbook.db`** 拷过去，它依然是懂你的那个它。

---

## 为什么做 SoulBook？（诚实对比）

| 能力维度 | 散装 Markdown 文件 | 重型向量方案（Mem0 / Zep） | **SoulBook** |
| :--- | :--- | :--- | :--- |
| **安装与依赖** | 无 | 要装 Docker / 向量库 / 云端 Key | **0 外部依赖**（Node 22.5+ 内置 SQLite+FTS5） |
| **可迁移性** | 一堆零散 `.md` | 依赖库服务迁移麻烦 | **唯一单文件 `soulbook.db`**，U 盘拷走即用 |
| **省钱（KV 缓存保护）** | 每次改写就破坏缓存 | 视实现而定 | **100% 冻结保护**（开场仅 ~68 字固定前缀，省 99.69% Token） |
| **日常闲聊开销** | 照样读或塞提示词 | 还要调向量接口花钱耗时 | **0 查库 · `0.005 毫秒` · 0 Token**（100% 自动放行） |
| **换说法搜记忆** | 只能死字面匹配 | 强依赖外部向量模型 | **内置双语概念桥接 + 可选本地 Ollama / OpenAI 混合向量检索** |
| **老记忆搬家** | 手动复制粘贴 | 自己写脚本 | **内置 ChatGPT / Claude / 微信 / JSONL / 文本万能导入** |
| **性格养成** | 写死的人设提示词 | 无 | **可切换预设（通用助手 / 极客搭档 / 桌面伴侣）+ 限幅防跑偏 + 后悔药回滚** |
| **防 AI 忘了查书** | 全靠提示词祈祷 | 需改代码接入 | **开箱即用 `SessionStart` / `UserPromptSubmit` 自动触发钩子** |

---

## 30 秒上手

### 方式一：直接把仓库链接甩给你的 AI（推荐）
把本仓库地址发给 **Claude Code / Cursor / Codex / Antigravity**，对它说一句：
> “按 `INSTALL_FOR_AI.md` 帮我把 SoulBook 部署好并做完体检验收。”

### 方式二：自己敲 2 行命令（需 Node.js >= 22.5.0）
```bash
git clone <repo-url> SoulBook && cd SoulBook
node bin/soulbook.mjs setup --dir ~/.soulbook --preset assistant
node bin/soulbook.mjs doctor --dir ~/.soulbook
```
*(可选：在 `SoulBook/` 目录运行 `npm link`，即可在全局直接使用 `soulbook` 和 `soulbook-mcp` 命令。)*

---

## 四大核心用法

### 1. 把 ChatGPT / Claude / 微信养了半年的记忆收归本地
```bash
# 零额外 API Key：切好对话块交给当前 AI 提炼，再一键灌入数据库
node bin/soulbook.mjs import ./conversations.json --mode plan --json
cat distilled.json | node bin/soulbook.mjs ingest --stdin --dir ~/.soulbook --json

# 或配置任意兼容接口（DEEPSEEK_API_KEY / OPENAI_API_KEY）全自动提炼入库
node bin/soulbook.mjs import ./conversations.json --mode ai --dir ~/.soulbook --json
```

### 2. 完整记忆管理：写入、冲突覆盖、精准删除、做梦遗忘
```bash
# 写入新偏好，自动把旧习惯标记过期（不留矛盾）
node bin/soulbook.mjs write --chapter 02-prefs --title "饮品" \
  --fact "戒了咖啡，现在只喝无糖乌龙茶" \
  --replaces "咖啡" --dir ~/.soulbook --json

# 极速查记忆（字面 & 换说法都支持）
node bin/soulbook.mjs route "晚上熬夜提神推荐点饮料" --dir ~/.soulbook

# 查看记忆清单 & 按编号精准删掉记错的条目
node bin/soulbook.mjs list --dir ~/.soulbook
node bin/soulbook.mjs forget <条目ID> --dir ~/.soulbook

# 定期做梦整理：自动合并重复记忆、淡忘过时琐事
node bin/soulbook.mjs dream --decay-days 45 --dir ~/.soulbook
```

### 3. 可选开启“混合语义向量检索”（默认依然零依赖）
默认零配置开箱即用。如果你连**完全跨领域、一字不重合**的极端语义都想搜到（比如库里记“家中养着汤圆，品种是布偶猫”，问“宠物毛孩子叫啥”），只需配一行本地 **Ollama** 或在线 Embedding 接口，向量直接存入**同一个 `soulbook.db`**，断网自动优雅降级绝不报错：

```bash
# 使用本机 Ollama（100% 免费且数据不出本机）
export OLLAMA_EMBED_MODEL=nomic-embed-text
node bin/soulbook.mjs embed --dir ~/.soulbook
node bin/soulbook.mjs route "宠物毛孩子叫啥" --dir ~/.soulbook --hybrid
```

### 4. 可切换性格预设 + 后悔药 + 三套工业标准接口
- **性格预设**：`assistant`（默认通用助手）、`engineer`（极客编程搭档）、`companion`（伴侣/桌宠），随时用 `soulbook preset <名称>` 切换，单次微调限幅 `±8`，随时 `soulbook rollback` 一键撤回。
- **自动触发钩子**：[`hooks/session-start.mjs`](hooks/session-start.mjs)（开场自动载入冻结人设）与 [`hooks/prompt-recall.mjs`](hooks/prompt-recall.mjs)（闲聊 0 字输出，正事自动召回）。
- **标准 MCP 服务**：`node /绝对路径/SoulBook/bin/soulbook-mcp.mjs --dir ~/.soulbook`。
- **标准本地 HTTP 服务（OpenAPI 3.1）**：`node bin/soulbook.mjs serve --dir ~/.soulbook --port 3847 --token 你的密钥`。
- **Coopanion 桌宠适配层**：现成的薄适配包在 [`adapters/coopanion`](adapters/coopanion/package.json)，与所有其他 AI 工具共用同一个 `soulbook.db`。

---

## 真实可复现压测（`npm run bench`）

测试负载：**10,000 条互不重复记忆 · 200 轮对话（70% 闲聊 / 30% 精准查书）· 会话中途写入 20 次。**  
1 万条真实记忆单文件体积：**11.6 MB**。

| 指标 | 传统全量塞上下文 | **SoulBook（SQLite+FTS5）** |
| :--- | ---: | ---: |
| 开场冻结前缀长度 | 584,446 字 | **68 字** |
| 会话中途前缀变动次数 | 20 次 | **0 次** |
| KV 缓存保活率 | 90.0% | **100.0%** |
| 日常闲聊跳过率（0 查库） | 0.0% | **100.0%** |
| 日常闲聊平均耗时 | — | **0.005 毫秒** |
| 1 万条精准查书平均耗时 | — | **23.7 毫秒** |
| 目标记忆召回命中率 | — | **100.0%** |
| 未命中缓存 Token 节省率 | — | **99.69%** |

本机复现：
```bash
npm test    # 14 项全链路 + 3 进程并发 + 混合向量 + 抗注入极限测试
npm run bench
```

---

## 开源协议
MIT
