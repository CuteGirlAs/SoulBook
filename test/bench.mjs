#!/usr/bin/env node
// Industrial Benchmark: 10,000 memories x 200 turns (Naive Dump-All vs SoulBook v2 SQLite+FTS5)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { SoulBookDB } from '../src/db.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = path.join(ROOT, '.bench-v2-tmp');
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

const TOPICS = [
  ['悬疑电影', '老D悬疑'], ['乌龙茶', '无糖饮品'], ['深夜电脑', '作息习惯'],
  ['AI编程', 'DeepSeek'], ['群聊日常', '周末聚餐群'], ['键盘轴体', '外设偏好'],
  ['旅行计划', '西宁青海'], ['咖啡戒断', '健康习惯'], ['音乐歌单', '夜间降噪'],
  ['开源项目', 'SQLite架构'], ['火锅口味', '饮食习惯'], ['游戏联机', '周末娱乐'],
];
const CASUAL = ['哈哈', '晚安', '早安', '在吗', '吃了吗', '好困', '谢谢', '好的', 'ok', 'hi', 'lol', '笑死', '哦哦', '抱抱', '嗯嗯', '行吧'];

try {
  const db = new SoulBookDB(TMP).open();

  // Seed 10,000 memories in a single SQLite transaction
  const tSeed0 = performance.now();
  const batch = [];
  for (let i = 0; i < 10000; i++) {
    const [t1, t2] = TOPICS[i % TOPICS.length];
    batch.push({
      chapter: i % 2 === 0 ? '04-knowledge' : '02-prefs',
      title: `${t1}记录#${i}`,
      fact: `关于${t1}与${t2}的第${i}条经验总结：保持简洁高效、随时可查。`,
      tags: [t1, t2, `g${i % 50}`],
    });
  }
  db.ingestBatch(batch, { source: 'bench' });
  const seedMs = performance.now() - tSeed0;
  db.refreshPrefix();

  const prefix0 = db.getFrozenPrefix();
  const naivePrefixSize = batch.reduce((s, m) => s + m.title.length + m.fact.length + 12, 0);

  // Warmup
  db.route('哈哈');
  db.route('悬疑电影');

  const casualLat = [];
  const ftsLat = [];
  let casualSkipped = 0;
  let ftsHits = 0;
  let prefixMutations = 0;
  let sbInjectedChars = 0;
  let naiveTotalChars = 0;
  let naiveUncachedChars = 0;
  let naiveCacheBreaks = 0;

  for (let turn = 0; turn < 200; turn++) {
    // 20 mid-session writes
    if (turn % 10 === 5) {
      db.write({ chapter: '04-knowledge', title: `热写入${turn}`, fact: `第${turn}轮新增的一条实时记忆`, tags: ['实时'] });
      if (db.getFrozenPrefix() !== prefix0) prefixMutations++;
      naiveCacheBreaks++;
      naiveUncachedChars += naivePrefixSize;
    }

    const isCasualTurn = turn < 140; // 70% casual, 30% targeted
    if (isCasualTurn) {
      const q = CASUAL[turn % CASUAL.length];
      const t0 = performance.now();
      const r = db.route(q);
      casualLat.push(performance.now() - t0);
      if (!r.hit) casualSkipped++;
      sbInjectedChars += 0;
    } else {
      const [t1] = TOPICS[turn % TOPICS.length];
      const t0 = performance.now();
      const r = db.route(`帮我查一下${t1}的记录`, { topK: 3 });
      ftsLat.push(performance.now() - t0);
      if (r.hit) {
        ftsHits++;
        sbInjectedChars += JSON.stringify(r.items).length;
      }
    }
    naiveTotalChars += naivePrefixSize;
  }

  const avg = (a) => a.reduce((x, y) => x + y, 0) / (a.length || 1);
  const p99 = (a) => {
    const s = [...a].sort((x, y) => x - y);
    return s[Math.min(s.length - 1, Math.floor(s.length * 0.99))] || 0;
  };
  const dbSizeMb = (fs.statSync(path.join(TMP, 'soulbook.db')).size / 1024 / 1024).toFixed(2);
  const sbStabilityPct = (((200 - prefixMutations) / 200) * 100).toFixed(1);
  const naiveStabilityPct = (((200 - naiveCacheBreaks) / 200) * 100).toFixed(1);
  const sbUncachedChars = prefix0.length + sbInjectedChars;
  const charReductionPct = (100 - (sbUncachedChars / Math.max(1, naiveUncachedChars + naivePrefixSize)) * 100).toFixed(2);

  console.log('# SoulBook v2.1 In-Process Microbenchmark — 10,000 Memories × 200 Turns\n');
  console.log('> Note: All timings below are in-process `SoulBookDB` calls (excluding CLI/hook subprocess startup). Prefix stability & character reduction are computed from observed in-process string lengths, not provider KV-cache billing telemetry.\n');
  console.log(`- Bulk ingest 10,000 rows into SQLite+FTS5: **${seedMs.toFixed(0)} ms** (DB size: **${dbSizeMb} MB**)`);
  console.log(`- Frozen L0 prefix size: **${prefix0.length} chars** (vs Naive dump: **${naivePrefixSize.toLocaleString()} chars**)\n`);
  console.log('| Metric | Naive Dump-All | SoulBook (SQLite+FTS5) |');
  console.log('| :--- | ---: | ---: |');
  console.log(`| Observed mid-session L0 prefix mutations | ${naiveCacheBreaks} | **${prefixMutations}** |`);
  console.log(`| In-process L0 prefix stability rate (observed) | ${naiveStabilityPct}% | **${sbStabilityPct}%** |`);
  console.log(`| Casual-chat zero-SQL skip rate (in-process) | 0.0% | **${((casualSkipped / 140) * 100).toFixed(1)}%** |`);
  console.log(`| Avg in-process \`route()\` casual gate latency | — | **${avg(casualLat).toFixed(3)} ms** |`);
  console.log(`| Avg in-process FTS5 lookup @ 10,000 rows | — | **${avg(ftsLat).toFixed(3)} ms** |`);
  console.log(`| p99 in-process FTS5 lookup @ 10,000 rows | — | **${p99(ftsLat).toFixed(3)} ms** |`);
  console.log(`| Targeted recall hit rate | — | **${((ftsHits / 60) * 100).toFixed(1)}%** |`);
  console.log(`| Formula-estimated uncached prompt char reduction | — | **${charReductionPct}%** |`);

  db.close();
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}
