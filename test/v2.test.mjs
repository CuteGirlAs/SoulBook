import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { SoulBookDB } from '../src/db.mjs';
import { detectFormat, parseChatLog, importSource, buildAiPrompt, resolveLlmCreds } from '../src/importer.mjs';
import { startServer } from '../src/server.mjs';
import { fetchPublicUrl, isPublicHost, isPublicIp, resolveAndValidatePublicHost } from '../src/web-learn.mjs';
import coopanionDef from '../src/coopanion.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = path.join(ROOT, '.v2-test-tmp');
const MCP_ENTRY = path.join(ROOT, 'src', 'mcp.mjs');
const CLI_ENTRY = path.join(ROOT, 'src', 'cli.mjs');

function freshDir(name) {
  const d = path.join(TMP, name);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function runCli(args, stdinText = null) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c.toString('utf8')));
    child.stderr.on('data', (c) => (stderr += c.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
    if (stdinText !== null) child.stdin.write(stdinText);
    child.stdin.end();
  });
}

async function main() {
  fs.rmSync(TMP, { recursive: true, force: true });
  try {
    // T1: SQLite+FTS5 Init & Frozen Prefix Cache Protection
    {
      const dir = freshDir('t1');
      const db = new SoulBookDB(dir).open();
      const prefix0 = db.getFrozenPrefix();
      assert.ok(prefix0.length > 0 && prefix0.length <= 360);
      for (let i = 0; i < 20; i++) {
        db.write({ chapter: '04-knowledge', title: `K${i}`, fact: `知识点 ${i}：SQLite FTS5 单文件亚毫秒检索` });
      }
      db.tune({ changes: { cute: 4 }, reason: 'cache test' });
      assert.equal(db.getFrozenPrefix(), prefix0, 'frozen prefix must remain 100% byte-identical mid-session');
      db.close();
      console.log('PASS T1: SQLite+FTS5 init & 100% prefix cache freeze');
    }

    // T2: Zero-SQL Casual Gate & Sub-ms FTS5 Lookup
    {
      const dir = freshDir('t2');
      const db = new SoulBookDB(dir).open();
      db.write({ chapter: '02-prefs', title: '饮品', fact: '爸爸喜欢喝无糖乌龙茶', tags: ['乌龙茶', '饮品'] });
      // Warm up 1 call to avoid cold V8 JIT / shared CI runner scheduling spikes, then average 50 runs
      const c1 = db.route('哈哈');
      assert.equal(c1.hit, false);
      assert.equal(c1.reason, 'casual');
      const N = 50;
      const t0 = performance.now();
      for (let i = 0; i < N; i++) {
        const c = db.route('哈哈');
        assert.equal(c.reason, 'casual');
      }
      const avgMs = (performance.now() - t0) / N;
      assert.ok(avgMs < 2, `casual gate avg too slow: ${avgMs}ms`);
      const h1 = db.route('乌龙茶');
      assert.equal(h1.hit, true);
      assert.ok(JSON.stringify(h1.items).includes('乌龙茶'));
      db.close();
      console.log(`PASS T2: casual gate (${avgMs.toFixed(4)}ms avg) & FTS5 hit (${h1.ms.toFixed(2)}ms)`);
    }

    // T3: Conflict Override & Bounded Evolution + Rollback
    {
      const dir = freshDir('t3');
      const db = new SoulBookDB(dir).open();
      db.write({ chapter: '02-prefs', title: '咖啡', fact: '爸爸爱喝冰美式', tags: ['冰美式'] });
      db.write({ chapter: '02-prefs', title: '戒咖啡', fact: '爸爸最近戒咖啡改喝乌龙茶了', tags: ['乌龙茶', '咖啡'], replaces: '冰美式' });
      const r = db.route('咖啡');
      assert.equal(r.hit, true);
      const s = JSON.stringify(r.items);
      assert.ok(s.includes('乌龙茶'));
      assert.ok(!s.includes('爱喝冰美式'), 'superseded entry must be excluded from FTS5');
      const before = db.stats().traits.humor;
      db.tune({ changes: { humor: 50 }, reason: 'clamp test' });
      assert.equal(db.stats().traits.humor, Math.min(100, before + 8));
      db.rollback();
      assert.equal(db.stats().traits.humor, before);
      db.close();
      console.log('PASS T3: conflict override & bounded trait rollback');
    }

    // T4: Dream Consolidation & Forgetting Curve
    {
      const dir = freshDir('t4');
      const db = new SoulBookDB(dir).open();
      db.write({ chapter: '04-knowledge', title: 'old1', fact: '一条很久以前的临时杂事' });
      // Age the entry artificially to 90 days ago
      const oldTs = Date.now() - 90 * 86400_000;
      db.db.prepare('UPDATE entries SET updated_at = ?, last_hit_at = ? WHERE title = ?').run(oldTs, oldTs, 'old1');
      db.write({ chapter: '02-prefs', title: 'keep1', fact: '重要铁律：不要客服腔', hits: 3 });
      const res = db.dream({ decayDays: 45 });
      assert.ok(res.archivedCount >= 1, 'stale L1 entry must be archived by dream()');
      db.close();
      console.log(`PASS T4: dream() archived ${res.archivedCount} stale L1 noise`);
    }

    // T5: Universal Chat Importer (ChatGPT, Claude, WeChat, JSONL, Text) + Plan + Heuristic
    {
      const dir = freshDir('t5');
      const db = new SoulBookDB(dir).open();
      const chatgptJson = JSON.stringify([{
        title: 'Coffee Chat',
        mapping: {
          n1: { message: { author: { role: 'user' }, create_time: 1700000001, content: { parts: ['我平时最喜欢喝乌龙茶，讨厌太甜的奶茶。'] } } },
          n2: { message: { author: { role: 'assistant' }, create_time: 1700000002, content: { parts: ['记下了！'] } } },
        },
      }]);
      assert.equal(detectFormat('conversations.json', chatgptJson), 'chatgpt');
      assert.ok(parseChatLog(chatgptJson, { format: 'chatgpt' }).length >= 1);

      const claudeJson = JSON.stringify([{
        name: 'Claude Chat',
        chat_messages: [{ sender: 'human', text: '我叫小明，平时喜欢看悬疑电影。', created_at: '2026-01-01T00:00:00Z' }],
      }]);
      assert.equal(detectFormat('claude.json', claudeJson), 'claude');
      assert.ok(parseChatLog(claudeJson, { format: 'claude' }).length >= 1);

      const wechatTxt = '2026-12-22 10:30:15 Alice\n记住我每天晚上11点半提醒我睡觉\n2026-12-22 10:31:00 Assistant\n好嘞！\n';
      assert.equal(detectFormat('wechat.txt', wechatTxt), 'wechat');
      assert.ok(parseChatLog(wechatTxt, { format: 'wechat' }).length >= 2);

      const sampleFile = path.join(dir, 'sample-chatgpt.json');
      fs.writeFileSync(sampleFile, chatgptJson, 'utf8');
      const plan = await importSource(db, sampleFile, { mode: 'plan' });
      assert.equal(plan.ok, true);
      assert.ok(plan.chunks.length >= 1);
      const imp = await importSource(db, sampleFile, { mode: 'heuristic' });
      assert.equal(imp.ok, true);
      assert.ok(imp.extractedCount >= 1);
      db.close();
      console.log(`PASS T5: universal importer (ChatGPT/Claude/WeChat/plan/heuristic -> ${imp.extractedCount} extracted)`);
    }

    // T6: CLI --json, human output, prefix, write, tune, rollback, dream, export md & stdin ingest pipe
    {
      const dir = freshDir('t6');
      const r1 = await runCli(['init', '--dir', dir, '--json']);
      assert.equal(r1.code, 0, r1.stderr);
      const rPrefix = await runCli(['prefix', '--dir', dir, '--json']);
      assert.equal(rPrefix.code, 0, rPrefix.stderr);
      assert.ok(JSON.parse(rPrefix.stdout).prefix.length > 0, 'CLI prefix must be non-empty');
      const rWrite = await runCli(['write', '--chapter', '02-prefs', '--title', '茶饮', '--fact', '喜欢无糖乌龙茶', '--tags', '茶,饮品', '--dir', dir, '--json']);
      assert.equal(rWrite.code, 0, rWrite.stderr);
      const rHumanRoute = await runCli(['route', '乌龙茶', '--dir', dir]);
      assert.equal(rHumanRoute.code, 0, rHumanRoute.stderr);
      assert.ok(rHumanRoute.stdout.includes('乌龙茶'), `human route output broken: ${rHumanRoute.stdout}`);
      const rTune = await runCli(['tune', '--set', 'humor=+5', '--reason', 'cli test', '--dir', dir, '--json']);
      assert.equal(rTune.code, 0, rTune.stderr);
      assert.equal(JSON.parse(rTune.stdout).applied.humor, 5, 'CLI tune must actually apply delta');
      const rRb = await runCli(['rollback', '--dir', dir, '--json']);
      assert.equal(rRb.code, 0, rRb.stderr);
      assert.equal(JSON.parse(rRb.stdout).ok, true);
      const rMd = await runCli(['export', '--format', 'md', '--dir', dir]);
      assert.equal(rMd.code, 0, rMd.stderr);
      assert.ok(rMd.stdout.includes('无糖乌龙茶'));
      const payload = JSON.stringify({ entries: [{ chapter: '04-knowledge', title: 'PipeTest', fact: 'CLI管道批量导入测试成功', tags: ['CLI'] }] });
      const r2 = await runCli(['ingest', '--stdin', '--dir', dir, '--json'], payload);
      assert.equal(r2.code, 0, r2.stderr);
      const r3 = await runCli(['route', '管道批量导入', '--dir', dir, '--json']);
      assert.equal(r3.code, 0, r3.stderr);
      assert.ok(r3.stdout.includes('PipeTest'));
      console.log('PASS T6: UNIX CLI full command suite (init/prefix/write/route/tune/rollback/export-md/ingest)');
    }

    // T7: Industrial OpenAPI Local HTTP REST Server (ALL endpoints)
    {
      const dir = freshDir('t7');
      const srv = await startServer({ dir, host: '127.0.0.1', port: 0, token: 'test-tok' });
      const auth = { Authorization: 'Bearer test-tok', 'Content-Type': 'application/json' };
      try {
        const unauth = await fetch(`${srv.url}/v1/health`);
        assert.equal(unauth.status, 401);
        const h = await fetch(`${srv.url}/v1/health`, { headers: auth }).then((r) => r.json());
        assert.equal(h.ok, true);
        const pf = await fetch(`${srv.url}/v1/prefix`, { headers: auth }).then((r) => r.json());
        assert.ok(pf.ok && pf.chars > 0);
        const w = await fetch(`${srv.url}/v1/entries`, {
          method: 'POST', headers: auth,
          body: JSON.stringify({ chapter: '02-prefs', title: 'REST测试', fact: '标准REST接口写入正常', tags: ['REST'] }),
        }).then((r) => r.json());
        assert.equal(w.ok, true);
        const ls = await fetch(`${srv.url}/v1/entries?chapter=02-prefs`, { headers: auth }).then((r) => r.json());
        assert.ok(ls.ok && ls.items.length >= 1);
        const rt = await fetch(`${srv.url}/v1/route`, {
          method: 'POST', headers: auth,
          body: JSON.stringify({ query: 'REST接口' }),
        }).then((r) => r.json());
        assert.equal(rt.hit, true);
        const tu = await fetch(`${srv.url}/v1/traits`, {
          method: 'PATCH', headers: auth,
          body: JSON.stringify({ changes: { humor: 4 }, reason: 'rest tune' }),
        }).then((r) => r.json());
        assert.equal(tu.applied.humor, 4, 'REST PATCH /v1/traits must apply changes');
        const rb = await fetch(`${srv.url}/v1/rollback`, {
          method: 'POST', headers: auth, body: JSON.stringify({}),
        }).then((r) => r.json());
        assert.equal(rb.ok, true, 'REST POST /v1/rollback without snapshotId must restore latest');
        const dr = await fetch(`${srv.url}/v1/dream`, {
          method: 'POST', headers: auth, body: JSON.stringify({ dryRun: true }),
        }).then((r) => r.json());
        assert.equal(dr.dryRun, true);
        const ex = await fetch(`${srv.url}/v1/export?format=md`, { headers: auth }).then((r) => r.json());
        assert.ok(ex.ok && ex.markdown.includes('标准REST接口写入正常'));
        const spec = await fetch(`${srv.url}/v1/openapi.json`, { headers: auth }).then((r) => r.json());
        assert.equal(spec.openapi, '3.1.0');
      } finally {
        await srv.close();
      }
      console.log('PASS T7: OpenAPI 3.1 REST server ALL endpoints + Bearer auth');
    }

    // T8: MCP Stdio JSON-RPC 2.0 FULL Tool E2E (every tool & op!)
    {
      const dir = freshDir('t8');
      const sampleTxt = path.join(dir, 'sample-wechat.txt');
      fs.writeFileSync(sampleTxt, '2026-12-22 10:30:00 用户\n记住我最喜欢吃抹茶冰淇淋\n', 'utf8');
      const child = spawn(process.execPath, [MCP_ENTRY, '--dir', dir], { stdio: ['pipe', 'pipe', 'pipe'] });
      const responses = new Map();
      let buf = '';
      const sendReq = (id, method, params = {}) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`MCP timeout on ${method}#${id}`)), 8000);
        responses.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          const fn = responses.get(msg.id);
          if (fn) { responses.delete(msg.id); fn(msg); }
        }
      });

      const rInit = await sendReq(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '2.0' } });
      assert.equal(rInit.result.serverInfo.name, 'soulbook-mcp');
      const rList = await sendReq(2, 'tools/list');
      assert.equal(rList.result.tools.length, 4);

      const callMcp = async (id, name, args) => {
        const res = await sendReq(id, 'tools/call', { name, arguments: args });
        assert.ok(!res.result.isError, `MCP ${name} failed: ${res.result.content?.[0]?.text}`);
        return JSON.parse(res.result.content[0].text);
      };

      const mPrefix = await callMcp(3, 'soulbook_lookup', { op: 'prefix' });
      assert.ok(mPrefix.prefix.length > 0);
      const mWrite = await callMcp(4, 'soulbook_write', { op: 'write', chapter: '02-prefs', title: 'MCP饮品', fact: '喜欢手冲耶加雪菲', tags: ['咖啡'] });
      assert.equal(mWrite.ok, true);
      const mRoute = await callMcp(5, 'soulbook_lookup', { op: 'route', query: '耶加雪菲' });
      assert.equal(mRoute.hit, true);
      const mChap = await callMcp(6, 'soulbook_lookup', { op: 'chapter', chapter: '02-prefs' });
      assert.ok(mChap.entries.length >= 1);
      const mView = await callMcp(7, 'soulbook_lookup', { op: 'view', section: 'traits' });
      assert.ok(typeof mView === 'object' && Object.keys(mView).length > 0);
      const mTune = await callMcp(8, 'soulbook_write', { op: 'tune', changes: { humor: 3 }, reason: 'mcp tune' });
      assert.equal(mTune.applied.humor, 3);
      const mRb = await callMcp(9, 'soulbook_write', { op: 'rollback' });
      assert.equal(mRb.ok, true);
      const mDream = await callMcp(10, 'soulbook_write', { op: 'dream', dryRun: true });
      assert.equal(mDream.dryRun, true);
      const mImp = await callMcp(11, 'soulbook_import', { inputPath: sampleTxt, mode: 'heuristic', dryRun: true });
      assert.equal(mImp.ok, true);
      assert.ok(mImp.extractedCount >= 1);

      child.stdin.end();
      await new Promise((r) => child.once('exit', r));
      console.log('PASS T8: MCP stdio server FULL E2E (all lookup/write/tune/rollback/dream/import ops)');
    }

    // T9: Coopanion World API 6 Adapter + v1 Auto-Migration
    {
      const dir = freshDir('t9');
      const world = coopanionDef.create({ dataDir: dir, cfg: { enabled: true, bookDir: path.join(dir, 'book') } });
      assert.equal(world.id, coopanionDef.id);
      await world.start();
      const vars = world.envPromptVars();
      assert.ok(vars['soulbook.prefix'].length > 0);
      const tools = Object.fromEntries(world.tools().map((t) => [t.name, t.handler]));
      await tools.soulbook_write({ op: 'write', chapter: '02-prefs', title: '电影', fact: '爸爸爱看悬疑推理片', tags: ['悬疑'] });
      const lr = await tools.soulbook_lookup({ op: 'route', query: '悬疑推理' });
      assert.ok(lr.includes('悬疑'));
      const vr = await tools.soulbook_lookup({ op: 'view', section: 'entries' });
      assert.ok(!vr.includes('[object Object]') && vr.includes('悬疑推理片'));
      const cr = await tools.soulbook_lookup({ op: 'chapter', chapter: '02-prefs' });
      assert.ok(cr.includes('悬疑推理片'));
      await world.stop();
      console.log('PASS T9: Coopanion World API 6 thin adapter over SQLite (companion preset)');
    }

    // T10: Bilingual Concept-Bridge Recall for Paraphrased Queries
    {
      const dir = freshDir('t10');
      const db = new SoulBookDB(dir).open();
      db.write({ chapter: '02-prefs', title: '饮品习惯', fact: '戒了咖啡，现在只喝无糖乌龙茶', tags: ['饮品'] });
      db.write({ chapter: '02-prefs', title: '娱乐偏好', fact: '周末爱看悬疑推理片', tags: ['影视'] });
      // Paraphrased query containing ZERO literal characters from "咖啡/乌龙茶"
      const r1 = db.route('晚上熬夜提神推荐点饮料');
      assert.equal(r1.hit, true, 'paraphrased drink query must hit via concept bridge');
      assert.ok(JSON.stringify(r1.items).includes('乌龙茶'));
      assert.equal(r1.items[0].matchType, 'concept');
      // Another paraphrase: "有啥忌口" -> matches "戒了咖啡"
      const r2 = db.route('我平时有啥忌口');
      assert.equal(r2.hit, true, 'paraphrased diet query must hit via concept bridge');
      assert.ok(JSON.stringify(r2.items).includes('乌龙茶'));
      // Exact query still ranks as exact match
      const r3 = db.route('乌龙茶');
      assert.equal(r3.hit, true);
      assert.equal(r3.items[0].matchType, 'exact');
      db.close();
      console.log('PASS T10: paraphrased concept-bridge recall (exact + concept)');
    }

    // T11: Pluggable Persona Presets (assistant / engineer / companion / custom)
    {
      const dir = freshDir('t11');
      const db = new SoulBookDB(dir).open();
      assert.equal(db.getPreset(), 'assistant');
      assert.ok('concise' in db.view('traits'));
      assert.ok(!('clingy' in db.view('traits')), 'default generic preset must not force pet traits');
      db.applyPreset('engineer');
      assert.equal(db.getPreset(), 'engineer');
      assert.equal(db.view('traits').rigor, 88);
      db.applyPreset('companion');
      assert.equal(db.getPreset(), 'companion');
      assert.equal(db.view('traits').cute, 65);
      db.tune({ changes: { creativity: 6 }, reason: 'custom dim', allowCustom: true });
      assert.equal(db.view('traits').creativity, 56);
      db.rollback();
      assert.ok(!('creativity' in db.view('traits')));
      db.close();
      console.log('PASS T11: pluggable persona presets (assistant/engineer/companion/custom + rollback)');
    }

    // T12: Zero-Friction Setup, Migration Path Refresh, Clean Uninstall, Doctor & Auto-Recall Hooks
    {
      const fakeHome = freshDir('t12-home');
      fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
      fs.mkdirSync(path.join(fakeHome, '.cursor'), { recursive: true });
      fs.mkdirSync(path.join(fakeHome, '.gemini', 'config'), { recursive: true });
      // Pre-populate unrelated Claude settings & hook to ensure setup/uninstall NEVER clobber them
      const claudeSettingsPath = path.join(fakeHome, '.claude', 'settings.json');
      fs.writeFileSync(
        claudeSettingsPath,
        JSON.stringify({
          theme: 'dark',
          hooks: {
            UserPromptSubmit: [{ matcher: '', hooks: [{ type: 'command', command: 'echo my-other-hook' }] }],
          },
        }, null, 2),
        'utf8'
      );

      const bookDir = path.join(fakeHome, 'my-soulbook');
      const movedBookDir = path.join(fakeHome, 'moved-soulbook');

      // 12a. Selective install: ONLY claude & cursor (antigravity intentionally excluded!)
      const rSetup = await runCli(['setup', '--dir', bookDir, '--target', 'claude,cursor', '--home', fakeHome, '--preset', 'engineer', '--json']);
      assert.equal(rSetup.code, 0, rSetup.stderr);
      const setupData = JSON.parse(rSetup.stdout);
      assert.equal(setupData.ok, true);
      assert.equal(setupData.db.preset, 'engineer');
      assert.equal(setupData.installed.length, 2, 'selective --target claude,cursor must only wire 2 clients');
      assert.ok(!fs.existsSync(path.join(fakeHome, '.gemini', 'config', 'skills', 'soulbook', 'SKILL.md')), 'unselected client must not be touched');
      assert.equal(setupData.hooksInstalled.length, 2, 'must auto-wire hooks by default for claude & cursor');
      assert.ok(fs.existsSync(path.join(fakeHome, '.claude', 'skills', 'soulbook', 'SKILL.md')));
      const claudeSettings = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'));
      assert.equal(claudeSettings.theme, 'dark', 'existing user settings must be preserved');
      assert.equal(claudeSettings.hooks.SessionStart.length, 1);
      assert.equal(claudeSettings.hooks.UserPromptSubmit.length, 2, 'existing user hook + SoulBook hook must coexist');
      const cursorMdc = fs.readFileSync(path.join(fakeHome, '.cursor', 'rules', 'soulbook.mdc'), 'utf8');
      assert.ok(cursorMdc.includes('alwaysApply: true'), 'cursor rule must set alwaysApply: true');

      // 12b. Seamless migration: re-run setup with movedBookDir -> updates paths in-place with ZERO duplicates!
      const rMove = await runCli(['setup', '--dir', movedBookDir, '--target', 'claude,cursor,antigravity', '--home', fakeHome, '--json']);
      assert.equal(rMove.code, 0, rMove.stderr);
      const claudeSettings2 = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'));
      assert.equal(claudeSettings2.hooks.SessionStart.length, 1, 'setup must not duplicate SessionStart hook on migration');
      assert.equal(claudeSettings2.hooks.UserPromptSubmit.length, 2, 'setup must not duplicate UserPromptSubmit hook on migration');
      assert.ok(
        claudeSettings2.hooks.SessionStart[0].hooks[0].command.includes('moved-soulbook'),
        'Claude hook path must refresh in-place to moved-soulbook'
      );
      assert.ok(fs.existsSync(path.join(fakeHome, '.gemini', 'config', 'plugins', 'soulbook', 'hooks.json')));

      const rDoc = await runCli(['doctor', '--dir', bookDir, '--home', fakeHome, '--json']);
      assert.equal(rDoc.code, 0, rDoc.stderr);
      assert.equal(JSON.parse(rDoc.stdout).ok, true);

      // 12c. Seed a memory and test SessionStart + UserPromptSubmit auto-hooks
      const db = new SoulBookDB(bookDir).open();
      db.write({ chapter: '02-prefs', title: '饮品', fact: '戒了咖啡，现在只喝乌龙茶', tags: ['饮品'] });
      db.close();

      const runScript = (scriptRel, args, stdinText = null) => new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [path.join(ROOT, scriptRel), ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
        let out = '';
        child.stdout.on('data', (c) => (out += c.toString('utf8')));
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stdout: out.trim() }));
        if (stdinText !== null) child.stdin.write(stdinText);
        child.stdin.end();
      });

      const hStart = await runScript('hooks/session-start.mjs', ['--dir', bookDir]);
      assert.equal(hStart.code, 0);
      assert.ok(hStart.stdout.includes('SoulBook Session Prefix'));

      const hCasual = await runScript('hooks/prompt-recall.mjs', ['--dir', bookDir], JSON.stringify({ prompt: '哈哈' }));
      assert.equal(hCasual.code, 0);
      assert.equal(hCasual.stdout, '', 'casual prompt hook must output 0 tokens');

      const hHit = await runScript('hooks/prompt-recall.mjs', ['--dir', bookDir], JSON.stringify({ prompt: '晚上熬夜提神喝点啥' }));
      assert.equal(hHit.code, 0);
      assert.ok(hHit.stdout.includes('乌龙茶'), `prompt-recall hook must hit paraphrased query: ${hHit.stdout}`);

      // 12d. Clean uninstall: removes SoulBook skills & hooks while preserving unrelated settings/hooks AND soulbook.db!
      const rUn = await runCli(['uninstall', '--target', 'all', '--home', fakeHome, '--json']);
      assert.equal(rUn.code, 0, rUn.stderr);
      const unData = JSON.parse(rUn.stdout);
      assert.equal(unData.ok, true);
      assert.ok(unData.removed.length >= 5, `expected skills+hooks removed, got ${unData.removed.length}`);
      assert.ok(!fs.existsSync(path.join(fakeHome, '.claude', 'skills', 'soulbook', 'SKILL.md')));
      assert.ok(!fs.existsSync(path.join(fakeHome, '.cursor', 'rules', 'soulbook.mdc')));
      assert.ok(!fs.existsSync(path.join(fakeHome, '.gemini', 'config', 'plugins', 'soulbook')));
      const claudeAfter = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'));
      assert.equal(claudeAfter.theme, 'dark', 'uninstall must keep unrelated settings');
      assert.equal(claudeAfter.hooks.SessionStart, undefined, 'SoulBook SessionStart hook must be removed');
      assert.equal(claudeAfter.hooks.UserPromptSubmit.length, 1, 'unrelated user hook must survive uninstall');
      assert.equal(claudeAfter.hooks.UserPromptSubmit[0].hooks[0].command, 'echo my-other-hook');
      assert.ok(fs.existsSync(path.join(bookDir, 'soulbook.db')), 'uninstall must NEVER delete soulbook.db');

      console.log('PASS T12: selective setup, migration refresh, clean uninstall, doctor & auto-recall hooks');
    }

    // T13: Adversarial Edge Cases, Strict Flag Validation, CRUD Forget, Custom Chapters & Multi-Process Concurrency
    {
      const dir = freshDir('t13');

      // 13a. Missing value after --dir MUST fail (exit 1) and never silently open ~/.soulbook
      const rBadFlag = await runCli(['route', 'test', '--dir']);
      assert.equal(rBadFlag.code, 1, '--dir without value must exit 1');
      assert.ok(rBadFlag.stderr.includes('requires a value'), `expected clear flag error, got: ${rBadFlag.stderr}`);

      // 13b. --version works
      const rVer = await runCli(['--version', '--json']);
      assert.equal(rVer.code, 0);
      assert.equal(JSON.parse(rVer.stdout).version, '2.1.0');

      // 13c. Custom chapter auto-registers & survives export --format md, plus delta=3 starts at L3
      const rCustom = await runCli([
        'write', '--chapter', '05-projects', '--title', 'SoulBook',
        '--fact', '核心开源项目 SoulBook 底座架构', '--delta', '3', '--dir', dir, '--json',
      ]);
      assert.equal(rCustom.code, 0, rCustom.stderr);
      const customEntry = JSON.parse(rCustom.stdout).entry;
      assert.equal(customEntry.level, 3, 'delta=3 on insert must start at L3');
      const rList = await runCli(['list', '--chapter', '05-projects', '--dir', dir, '--json']);
      assert.equal(rList.code, 0, rList.stderr);
      assert.equal(JSON.parse(rList.stdout).count, 1);
      const rMd = await runCli(['export', '--format', 'md', '--dir', dir]);
      assert.ok(rMd.stdout.includes('05-projects') && rMd.stdout.includes('核心开源项目 SoulBook'), 'custom chapter must appear in md export');

      // 13d. FTS5 syntax-injection strings must NEVER crash route()
      const db = new SoulBookDB(dir).open();
      for (const nasty of ['" OR * (AND)', 'NOT --- ***', 'C++ / C# [test] ^foo', "'; DROP TABLE entries; --"]) {
        const res = db.route(nasty, { force: true });
        assert.equal(typeof res.hit, 'boolean');
      }
      db.close();

      // 13e. CLI forget <id> removes entry from list & route
      const rForget = await runCli(['forget', customEntry.id, '--dir', dir, '--json']);
      assert.equal(rForget.code, 0, rForget.stderr);
      assert.equal(JSON.parse(rForget.stdout).kind, 'archived');
      const rListAfter = await runCli(['list', '--dir', dir, '--json']);
      assert.equal(JSON.parse(rListAfter.stdout).count, 0);
      const rRouteAfter = await runCli(['route', 'SoulBook 底座架构', '--dir', dir, '--json']);
      assert.equal(JSON.parse(rRouteAfter.stdout).hit, false);

      // 13f. REST DELETE /v1/entries/:id + POST /v1/preset
      const srv = await startServer({ dir, host: '127.0.0.1', port: 0, token: 't13' });
      const auth = { Authorization: 'Bearer t13', 'Content-Type': 'application/json' };
      try {
        const cw = await fetch(`${srv.url}/v1/entries`, {
          method: 'POST', headers: auth,
          body: JSON.stringify({ chapter: '02-prefs', title: 'Temp', fact: '临时测试记忆条目' }),
        }).then((r) => r.json());
        const delRes = await fetch(`${srv.url}/v1/entries/${encodeURIComponent(cw.entry.id)}`, {
          method: 'DELETE', headers: auth,
        }).then((r) => r.json());
        assert.equal(delRes.ok, true);
        const del404 = await fetch(`${srv.url}/v1/entries/nonexistent_id`, { method: 'DELETE', headers: auth });
        assert.equal(del404.status, 404);
        const pr = await fetch(`${srv.url}/v1/preset`, {
          method: 'POST', headers: auth,
          body: JSON.stringify({ preset: 'engineer', reason: 't13 rest' }),
        }).then((r) => r.json());
        assert.equal(pr.preset, 'engineer');
      } finally {
        await srv.close();
      }

      // 13g. Multi-process concurrent writes to the SAME soulbook.db (busy_timeout torture test)
      const workerCode = `
        import { SoulBookDB } from ${JSON.stringify(new URL('../src/db.mjs', import.meta.url).href)};
        const dir = process.argv[1];
        const tag = process.argv[2];
        const db = new SoulBookDB(dir).open();
        for (let i = 0; i < 15; i++) {
          db.write({ chapter: '04-knowledge', title: tag + '-' + i, fact: '并发写入校验 ' + tag + ' 第 ' + i + ' 条' });
          db.route('并发写入校验', { topK: 2 });
        }
        db.close();
      `;
      const spawnWorker = (tag) => new Promise((resolve, reject) => {
        const c = spawn(process.execPath, ['--input-type=module', '-e', workerCode, dir, tag], { stdio: ['ignore', 'pipe', 'pipe'] });
        let err = '';
        c.stderr.on('data', (d) => (err += d.toString('utf8')));
        c.on('error', reject);
        c.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`worker ${tag} failed (${code}): ${err}`))));
      });
      await Promise.all([spawnWorker('W1'), spawnWorker('W2'), spawnWorker('W3')]);
      const dbCheck = new SoulBookDB(dir).open();
      assert.equal(dbCheck.listEntries({ limit: 100 }).length, 45, 'all 3x15 concurrent writes must persist cleanly');
      const qc = dbCheck.db.prepare('PRAGMA quick_check').get();
      assert.equal(Object.values(qc)[0], 'ok', 'DB integrity must remain ok after multi-process concurrent writes');
      dbCheck.close();

      console.log('PASS T13: adversarial flags, FTS5 injection, custom chapters, forget CRUD & 3-process concurrency');
    }

    // T14: Optional Hybrid Semantic Vector Search (Local Mock OpenAI/Ollama Embedder + Graceful Offline Fallback)
    {
      const dir = freshDir('t14');
      // Deterministic 4D semantic mock server: maps niche expedition vocabulary outside all 16 built-in concept groups
      const mockEmbedServer = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => (raw += c));
        req.on('end', () => {
          const body = JSON.parse(raw || '{}');
          const inputs = Array.isArray(body.input) ? body.input : [body.prompt || ''];
          const data = inputs.map((txt, index) => {
            const s = String(txt);
            let vec = [0.0, 0.0, 0.0, 1.0];
            if (/破冰船|极地|南极|冰川|科考/.test(s)) vec = [0.98, 0.15, 0.0, 0.0];
            else if (/单板|雪场|粉雪/.test(s)) vec = [0.0, 0.98, 0.15, 0.0];
            return { index, embedding: vec };
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ model: body.model || 'mock-embed-v1', data }));
        });
      });
      await new Promise((r) => mockEmbedServer.listen(0, '127.0.0.1', r));
      const embedUrl = `http://127.0.0.1:${mockEmbedServer.address().port}/v1/embeddings`;

      try {
        const db = new SoulBookDB(dir).open();
        db.write({ chapter: '04-knowledge', title: '极地船', fact: '南极考察队使用的核心破冰船叫雪龙二号', tags: ['南极'] });
        db.write({ chapter: '02-prefs', title: '雪场', fact: '冬天最爱去禾木滑野雪粉雪单板', tags: ['单板'] });

        // Query with ZERO literal character overlap & OUTSIDE all 16 built-in concept groups
        const pureLex = db.route('冰川科考物资准备');
        assert.equal(pureLex.hit, false, 'pure FTS5+concept baseline misses out-of-domain zero-overlap query');

        const idxRes = await db.reindexEmbeddings({ embedOpts: { url: embedUrl, model: 'mock-embed-v1' } });
        assert.equal(idxRes.ok, true);
        assert.equal(idxRes.indexed, 2);
        assert.equal(db.stats().embeddings, 2);

        const hyb = await db.routeHybrid('冰川科考物资准备', {
          embedOpts: { url: embedUrl, model: 'mock-embed-v1' },
        });
        assert.equal(hyb.hit, true, 'hybrid vector recall must hit zero-overlap semantic query');
        assert.equal(hyb.hybrid, true);
        assert.ok(hyb.items[0].fact.includes('雪龙二号'));
        assert.equal(hyb.items[0].matchType, 'semantic');

        // Verify prompt-recall hook ALSO honors hybrid embeddings when SOULBOOK_EMBED_URL is set!
        const hookHyb = await new Promise((resolve, reject) => {
          const child = spawn(
            process.execPath,
            [path.join(ROOT, 'hooks', 'prompt-recall.mjs'), '--dir', dir],
            {
              stdio: ['pipe', 'pipe', 'pipe'],
              env: { ...process.env, SOULBOOK_EMBED_URL: embedUrl, SOULBOOK_EMBED_MODEL: 'mock-embed-v1' },
            }
          );
          let out = '';
          child.stdout.on('data', (c) => (out += c.toString('utf8')));
          child.on('error', reject);
          child.on('close', (code) => resolve({ code, stdout: out.trim() }));
          child.stdin.write(JSON.stringify({ prompt: '冰川科考物资准备' }));
          child.stdin.end();
        });
        assert.equal(hookHyb.code, 0);
        assert.ok(hookHyb.stdout.includes('雪龙二号') && hookHyb.stdout.includes('hybrid'), `prompt-recall hook must use hybrid recall: ${hookHyb.stdout}`);

        // Close mock server and verify graceful fallback to FTS5 without crashing!
        await new Promise((r) => mockEmbedServer.close(r));
        const fb = await db.routeHybrid('雪龙二号', {
          embedOpts: { url: embedUrl, model: 'mock-embed-v1', timeoutMs: 1000 },
        });
        assert.equal(fb.hit, true, 'offline embedder must gracefully fall back to FTS5');
        assert.equal(fb.hybrid, false);
        assert.ok(fb.fallbackReason);
        db.close();
      } finally {
        try { mockEmbedServer.close(); } catch {}
      }
      console.log('PASS T14: optional hybrid vector search (zero-overlap semantic hit, hook wiring & offline fallback)');
    }

    // T15: v2.1 Hardening (Antigravity protojson hooks + debounce + capture hint, demo, security guard, truncation warning, OpenAPI 3.1)
    {
      const fakeHome = freshDir('t15-home');
      fs.mkdirSync(path.join(fakeHome, '.gemini', 'config'), { recursive: true });
      const dir = path.join(fakeHome, 'book');

      const rSetup = await runCli(['setup', '--dir', dir, '--target', 'antigravity', '--home', fakeHome, '--json']);
      assert.equal(rSetup.code, 0, rSetup.stderr);
      const agyHooksPath = path.join(fakeHome, '.gemini', 'config', 'plugins', 'soulbook', 'hooks.json');
      const agyHooks = JSON.parse(fs.readFileSync(agyHooksPath, 'utf8'));
      assert.ok(agyHooks['soulbook-auto-recall'].SessionStart, 'Antigravity hook must register SessionStart');
      assert.ok(agyHooks['soulbook-auto-recall'].PreInvocation, 'Antigravity hook must register PreInvocation (not UserPromptSubmit)');
      assert.equal(agyHooks['soulbook-auto-recall'].UserPromptSubmit, undefined);
      assert.ok(agyHooks['soulbook-auto-recall'].PreInvocation[0].command.includes('--format antigravity'));

      const db = new SoulBookDB(dir).open();
      db.write({ chapter: '01-people', title: '小猫', fact: '家里养了一只布偶猫叫汤圆', tags: ['猫'] });
      db.close();

      const runHook = (scriptRel, args, stdinObj) => new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [path.join(ROOT, scriptRel), ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
        let out = '';
        child.stdout.on('data', (c) => (out += c.toString('utf8')));
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stdout: out.trim() }));
        if (stdinObj !== undefined) child.stdin.write(JSON.stringify(stdinObj));
        child.stdin.end();
      });

      // 15a. Antigravity SessionStart outputs strict protojson
      const agyStart = await runHook('hooks/session-start.mjs', ['--dir', dir, '--format', 'antigravity'], { conversationId: 'c1' });
      assert.equal(agyStart.code, 0);
      const agyStartJson = JSON.parse(agyStart.stdout);
      assert.ok(agyStartJson.injectSteps?.[0]?.systemMessage?.systemMessage?.includes('SoulBook Session Prefix'));

      // 15b. Antigravity PreInvocation reads lastUserInput & recalls via new c_pet concept group
      const agyHit = await runHook('hooks/prompt-recall.mjs', ['--dir', dir, '--format', 'antigravity'], {
        invocationNum: 0,
        lastUserInput: '帮我查查宠物粮买哪种好',
      });
      const agyHitJson = JSON.parse(agyHit.stdout);
      assert.ok(agyHitJson.injectSteps?.[0]?.systemMessage?.systemMessage?.includes('汤圆'), `expected pet recall: ${agyHit.stdout}`);

      // 15c. Antigravity PreInvocation debounces invocationNum > 0 -> returns {}
      const agyDebounce = await runHook('hooks/prompt-recall.mjs', ['--dir', dir, '--format', 'antigravity'], {
        invocationNum: 2,
        lastUserInput: '帮我查查宠物粮买哪种好',
      });
      assert.deepEqual(JSON.parse(agyDebounce.stdout), {}, 'invocationNum > 0 must debounce to empty {}');

      // 15d. Capture hint fires when user states durable preference change
      const agyCapture = await runHook('hooks/prompt-recall.mjs', ['--dir', dir, '--format', 'antigravity'], {
        invocationNum: 0,
        lastUserInput: '记住我以后改喝无糖绿茶了',
      });
      const agyCapJson = JSON.parse(agyCapture.stdout);
      assert.ok(
        agyCapJson.injectSteps?.[0]?.systemMessage?.systemMessage?.includes('SoulBook Capture Hint'),
        `expected capture hint: ${agyCapture.stdout}`
      );

      // 15e. Interactive 3-second showcase `soulbook demo --json`
      const rDemo = await runCli(['demo', '--json']);
      assert.equal(rDemo.code, 0, rDemo.stderr);
      const demoData = JSON.parse(rDemo.stdout);
      assert.equal(demoData.ok, true);
      assert.equal(demoData.prefixFrozenUnchanged, true);
      assert.equal(demoData.casualGate.reason, 'casual');
      assert.equal(demoData.paraphrasedRecallEn.hit, true);
      assert.equal(demoData.paraphrasedRecallZh.hit, true);
      assert.equal(demoData.personaEvolution.rolledBack, true);

      // 15f. Non-loopback HTTP bind without --token MUST be rejected
      await assert.rejects(
        () => startServer({ dir, host: '0.0.0.0', port: 0 }),
        /Refusing to bind non-loopback host/
      );

      // 15g. Importer warns explicitly instead of silently truncating when maxChunks is exceeded
      const bigLogPath = path.join(fakeHome, 'big.txt');
      const lines = Array.from({ length: 120 }, (_, i) => `User: 这是第 ${i + 1} 条测试对话记录，内容足够长以便触发分块截断检测。`).join('\n');
      fs.writeFileSync(bigLogPath, lines, 'utf8');
      const impDb = new SoulBookDB(dir).open();
      const impPlan = await importSource(impDb, bigLogPath, { mode: 'plan', maxChunks: 1, maxChars: 400 });
      impDb.close();
      assert.equal(impPlan.ok, true);
      assert.equal(impPlan.truncated, true);
      assert.ok(impPlan.truncatedTurns > 0);
      assert.ok(impPlan.warning && impPlan.warning.includes('--max-chunks'));

      // 15h. OpenAPI 3.1 schema completeness check
      const spec = JSON.parse(fs.readFileSync(path.join(ROOT, 'openapi.json'), 'utf8'));
      assert.equal(spec.openapi, '3.1.0');
      assert.ok(spec.components?.schemas?.MemoryEntry);
      for (const [p, ops] of Object.entries(spec.paths)) {
        for (const [m, op] of Object.entries(ops)) {
          assert.ok(op.operationId && op.responses, `OpenAPI ${m.toUpperCase()} ${p} missing operationId/responses`);
        }
      }

      console.log('PASS T15: Antigravity protojson hooks + debounce + capture hints, demo, server guard, import truncation warning & OpenAPI 3.1');
    }

    // T16: P0 AI Importer Regression (messages array, creds isolation, HTTP 400, malformed JSON, partial & total failure)
    {
      const dir = freshDir('t16');
      // 16a. buildAiPrompt returns valid [{role, content}] messages array
      const msgs = buildAiPrompt('User: hello', ['concise', 'humor']);
      assert.ok(Array.isArray(msgs) && msgs.length >= 1, 'buildAiPrompt must return an array of message objects');
      assert.equal(msgs[msgs.length - 1].role, 'user');
      assert.ok(msgs[0].content.includes('concise') && msgs[0].content.includes('humor'));

      // 16b. resolveLlmCreds never mixes provider A key with provider B base URL
      const c1 = resolveLlmCreds({ env: { SOULBOOK_LLM_KEY: 'sk-custom', DEEPSEEK_API_KEY: 'sk-ds' } });
      assert.equal(c1.provider, 'soulbook');
      assert.equal(c1.apiKey, 'sk-custom');
      assert.ok(!c1.apiBase.includes('deepseek'), 'SOULBOOK_LLM_KEY must not be sent to deepseek base');
      const c2 = resolveLlmCreds({ apiKey: 'sk-explicit', env: { DEEPSEEK_API_KEY: 'sk-ds' } });
      assert.equal(c2.provider, 'custom');
      assert.ok(!c2.apiBase.includes('deepseek'), 'explicit apiKey must not be routed to deepseek base');
      const c3 = resolveLlmCreds({ env: { DEEPSEEK_API_KEY: 'sk-ds' } });
      assert.equal(c3.provider, 'deepseek');
      assert.ok(c3.apiBase.includes('deepseek'));

      // 16c. Local mock OpenAI-compatible server for success, 400, malformed, partial fail, total fail
      let scenario = 'ok';
      let callCount = 0;
      const mockLlm = http.createServer((req, res) => {
        callCount++;
        let raw = '';
        req.on('data', (c) => (raw += c));
        req.on('end', () => {
          const body = JSON.parse(raw || '{}');
          if (!Array.isArray(body.messages)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'messages must be an array' }));
            return;
          }
          if (scenario === 'http400') {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'bad request' }));
            return;
          }
          if (scenario === 'malformed') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{not-valid-json');
            return;
          }
          if (scenario === 'partial') {
            if (callCount === 1) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({
                choices: [{ message: { content: JSON.stringify({ entries: [{ chapter: '02-prefs', title: '饮品', fact: '喜欢手冲瑰夏咖啡', tags: ['咖啡'] }], traitHints: { humor: 3 } }) } }],
              }));
            } else {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'upstream error' }));
            }
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            choices: [{
              message: {
                content: JSON.stringify({
                  entries: [{ chapter: '02-prefs', title: '编辑器', fact: '主力使用 Neovim 写 Rust', tags: ['Rust'] }],
                  traitHints: { concise: 4 },
                }),
              },
            }],
          }));
        });
      });
      await new Promise((r) => mockLlm.listen(0, '127.0.0.1', r));
      const mockBase = `http://127.0.0.1:${mockLlm.address().port}/v1`;
      const logFile = path.join(dir, 'chat.txt');
      fs.writeFileSync(
        logFile,
        Array.from({ length: 16 }, (_, i) => `User: 对话内容第 ${i + 1} 句，包含足够字符用来切分多个测试块。`).join('\n'),
        'utf8'
      );

      try {
        const db = new SoulBookDB(dir).open();
        // Success
        scenario = 'ok'; callCount = 0;
        const rOk = await importSource(db, logFile, { mode: 'ai', apiBase: mockBase, apiKey: 'test-key', model: 'mock-m', maxChars: 2000 });
        assert.equal(rOk.ok, true);
        assert.equal(rOk.extractedCount, 1);
        assert.equal(rOk.tune.applied.concise, 4);
        assert.equal(db.view('traits').concise, 74);

        // HTTP 400 -> all failed -> ok:false
        scenario = 'http400'; callCount = 0;
        const r400 = await importSource(db, logFile, { mode: 'ai', apiBase: mockBase, apiKey: 'test-key', model: 'mock-m', maxChars: 2000 });
        assert.equal(r400.ok, false);
        assert.ok(r400.failedChunks >= 1 && r400.chunkErrors[0].status === 400);

        // Malformed JSON -> ok:false
        scenario = 'malformed'; callCount = 0;
        const rMal = await importSource(db, logFile, { mode: 'ai', apiBase: mockBase, apiKey: 'test-key', model: 'mock-m', maxChars: 2000 });
        assert.equal(rMal.ok, false);
        assert.ok(rMal.chunkErrors[0].reason.includes('Invalid provider JSON'));

        // Partial failure (2 chunks: #1 ok, #2 HTTP 500) -> ok:true, partialFailure:true, chunk 1 persisted!
        scenario = 'partial'; callCount = 0;
        const rPart = await importSource(db, logFile, { mode: 'ai', apiBase: mockBase, apiKey: 'test-key', model: 'mock-m', maxChars: 350, maxChunks: 2 });
        assert.equal(rPart.ok, true);
        assert.equal(rPart.partialFailure, true);
        assert.equal(rPart.succeededChunks, 1);
        assert.equal(rPart.failedChunks, 1);
        assert.equal(db.route('瑰夏咖啡').hit, true);

        // CLI non-zero exit when all chunks fail
        scenario = 'http400'; callCount = 0;
        const cliFail = await new Promise((resolve, reject) => {
          const c = spawn(process.execPath, [CLI_ENTRY, 'import', logFile, '--mode', 'ai', '--dir', dir, '--json'], {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, SOULBOOK_LLM_KEY: 'test-key', SOULBOOK_LLM_BASE: mockBase, SOULBOOK_LLM_MODEL: 'mock-m' },
          });
          let out = '';
          c.stdout.on('data', (d) => (out += d.toString('utf8')));
          c.on('error', reject);
          c.on('close', (code) => resolve({ code, out }));
        });
        assert.equal(cliFail.code, 1, 'CLI must exit non-zero when all AI import chunks fail');
        db.close();
      } finally {
        await new Promise((r) => mockLlm.close(r));
      }
      console.log('PASS T16: P0 AI importer (messages array, creds isolation, HTTP 400, malformed JSON, partial & total fail)');
    }

    // T17: P0 SSRF Hardening (trailing dot localhost., DNS loopback, IPv6 hex-mapped, redirect to loopback, byte cap)
    {
      let localHits = 0;
      const localSecretSrv = http.createServer((req, res) => {
        localHits++;
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('TOP_SECRET_LOCAL_DATA');
      });
      await new Promise((r) => localSecretSrv.listen(0, '127.0.0.1', r));
      const secretPort = localSecretSrv.address().port;

      try {
        // 17a. Trailing dot bypass & IPv4/IPv6 edge cases
        assert.equal(isPublicHost('localhost.'), false);
        assert.equal(isPublicHost('LOCALHOST..'), false);
        assert.equal(isPublicHost('127.0.0.1.'), false);
        assert.equal(isPublicIp('::ffff:7f00:1'), false);
        assert.equal(isPublicIp('::ffff:127.0.0.1'), false);
        assert.equal(isPublicIp('93.184.216.34'), true);

        const rDot = await fetchPublicUrl(`http://localhost.:${secretPort}/secret`);
        assert.equal(rDot.ok, false);
        assert.equal(localHits, 0, 'localhost. must NEVER reach local HTTP server');

        // 17b. Domain resolving to loopback blocked before connecting
        const rRebind = await fetchPublicUrl(`http://rebind.example:${secretPort}/secret`, {
          resolver: async () => [{ address: '127.0.0.1', family: 4 }],
        });
        assert.equal(rRebind.ok, false);
        assert.ok(rRebind.error.includes('blocked private/loopback'));
        assert.equal(localHits, 0);

        // 17c. Valid public DNS resolution succeeds with injectable resolver
        const rPub = await resolveAndValidatePublicHost('public.example', {
          resolver: async () => [{ address: '93.184.216.34', family: 4 }],
        });
        assert.equal(rPub.ok, true);
        assert.equal(rPub.address, '93.184.216.34');

        // 17d. Manual redirect re-validates every hop & blocks redirect to loopback
        const rRedir = await fetchPublicUrl('http://public.example/start', {
          resolver: async (host) => {
            if (host === 'public.example') return [{ address: '93.184.216.34', family: 4 }];
            return [{ address: '127.0.0.1', family: 4 }];
          },
          httpHop: async (parsed) => {
            if (parsed.hostname === 'public.example') {
              return { ok: false, status: 302, headers: { location: `http://127.0.0.1:${secretPort}/secret` }, text: '', redirect: `http://127.0.0.1:${secretPort}/secret` };
            }
            throw new Error('redirect to loopback should have been blocked before hop 2');
          },
        });
        assert.equal(rRedir.ok, false);
        assert.ok(rRedir.error.includes('blocked private/loopback'));
        assert.equal(localHits, 0);

        // 17e. Streaming byte cap stops reading early
        let hopMaxBytesSeen = 0;
        const rCap = await fetchPublicUrl('http://public.example/huge', {
          maxBytes: 256,
          resolver: async () => [{ address: '93.184.216.34', family: 4 }],
          httpHop: async (_p, _r, opts) => {
            hopMaxBytesSeen = opts.maxBytes;
            return { ok: true, status: 200, headers: {}, text: 'A'.repeat(opts.maxBytes), truncatedBytes: true, bytesRead: opts.maxBytes };
          },
        });
        assert.equal(rCap.ok, true);
        assert.equal(hopMaxBytesSeen, 256);
      } finally {
        await new Promise((r) => localSecretSrv.close(r));
      }
      console.log('PASS T17: P0 SSRF hardening (localhost., DNS loopback, IPv6 mapped, per-hop redirect & byte cap)');
    }

    // T18: P0 HTTP Server Default Mandatory Auth, Timing-Safe Token, Host/Origin/Referer & Content-Type 415
    {
      const dir = freshDir('t18');
      // Start on loopback WITHOUT explicit token -> MUST auto-generate random token & reject unauth!
      const srv = await startServer({ dir, host: '127.0.0.1', port: 0 });
      try {
        assert.equal(srv.generatedToken, true);
        assert.ok(typeof srv.token === 'string' && srv.token.length >= 32);

        // No token -> 401
        const rNoTok = await fetch(`${srv.url}/v1/health`);
        assert.equal(rNoTok.status, 401);

        // Wrong token -> 401
        const rBadTok = await fetch(`${srv.url}/v1/health`, { headers: { Authorization: 'Bearer wrong-token' } });
        assert.equal(rBadTok.status, 401);

        // Cross-site Origin -> 403
        const rCrossOrigin = await fetch(`${srv.url}/v1/health`, {
          headers: { Authorization: `Bearer ${srv.token}`, Origin: 'https://evil.example' },
        });
        assert.equal(rCrossOrigin.status, 403);
        assert.equal(rCrossOrigin.headers.get('access-control-allow-origin'), null);

        // Forged Host header -> 403 (using raw http.request)
        const port = new URL(srv.url).port;
        const rForgedHost = await new Promise((resolve, reject) => {
          const req = http.request({
            host: '127.0.0.1', port: Number(port), path: '/v1/health', method: 'GET',
            headers: { Host: `evil.example:${port}`, Authorization: `Bearer ${srv.token}` },
          }, (res) => { res.resume(); resolve(res.statusCode); });
          req.on('error', reject);
          req.end();
        });
        assert.equal(rForgedHost, 403);

        // text/plain simple request on POST -> 415
        const rTextPlain = await fetch(`${srv.url}/v1/entries`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${srv.token}`, 'Content-Type': 'text/plain' },
          body: JSON.stringify({ chapter: '02-prefs', fact: 'should be rejected' }),
        });
        assert.equal(rTextPlain.status, 415);

        // Valid Bearer + application/json -> 200
        const rGood = await fetch(`${srv.url}/v1/entries`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${srv.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ chapter: '02-prefs', title: 'AuthOK', fact: '认证与同源校验全部通过' }),
        });
        assert.equal(rGood.status, 200);
      } finally {
        await srv.close();
      }
      console.log('PASS T18: P0 HTTP server (mandatory auto-token, 401, cross-site Origin 403, forged Host 403, text/plain 415)');
    }

    // T19: P1 traitHints (ignored vs allowCustom) & replaces (exact ID, same-chapter scope, escaped wildcards)
    {
      const dir = freshDir('t19');
      const db = new SoulBookDB(dir).open();

      // 19a. Unknown trait is explicitly reported in ignored (not silently pretended)
      const tIgn = db.tune({ changes: { playful: 4 }, reason: 'test ignored' });
      assert.deepEqual(tIgn.applied, {});
      assert.ok(tIgn.ignored.playful, 'unknown trait must be reported in ignored');
      assert.equal(tIgn.snapshotId, null);

      // 19b. With allowCustom=true, custom trait persists & matches applied
      const tCust = db.tune({ changes: { playful: 4 }, reason: 'test custom', allowCustom: true });
      assert.equal(tCust.applied.playful, 4);
      assert.equal(db.view('traits').playful, 54);

      // 19c. replaces: exact ID match takes priority, wildcard %/_ escaped, other chapters untouched
      const eCoffeePref = db.write({ chapter: '02-prefs', title: '咖啡A', fact: '习惯每天喝一杯冰美式咖啡' }).entry;
      const eCoffeePref2 = db.write({ chapter: '02-prefs', title: '咖啡B', fact: '周末偶尔喝手冲黑咖啡' }).entry;
      const eCoffeeKnow = db.write({ chapter: '04-knowledge', title: '咖啡知识', fact: '咖啡豆烘焙度分浅中深三种' }).entry;

      // Wildcard '%' or '_' must NOT wipe entries!
      const rWild = db.write({ chapter: '02-prefs', title: '测试', fact: '百分号测试100%', replaces: '%' });
      assert.equal(rWild.replacedCount, 0, 'wildcard % must never wipe unrelated memories');
      assert.equal(db.listEntries({ chapter: '02-prefs' }).length, 3);

      // Exact ID match replaces ONLY eCoffeePref, leaving eCoffeePref2 & eCoffeeKnow untouched!
      const rById = db.write({ chapter: '02-prefs', title: '新饮品', fact: '改成只喝无糖乌龙茶', replaces: eCoffeePref.id });
      assert.equal(rById.replaceMode, 'id');
      assert.equal(rById.replacedCount, 1);
      assert.equal(rById.replacedItems[0].id, eCoffeePref.id);
      assert.ok(db.listEntries({ chapter: '02-prefs' }).some((x) => x.id === eCoffeePref2.id), 'other entry in same chapter must survive ID replace');
      assert.ok(db.listEntries({ chapter: '04-knowledge' }).some((x) => x.id === eCoffeeKnow.id), 'other chapter must survive');

      // Keyword replace in 02-prefs replaces eCoffeePref2 but NOT eCoffeeKnow in 04-knowledge!
      const rByKw = db.write({ chapter: '02-prefs', title: '戒咖啡', fact: '彻底不喝手冲了', replaces: '手冲黑咖啡' });
      assert.equal(rByKw.replaceMode, 'keyword');
      assert.equal(rByKw.replacedCount, 1);
      assert.equal(rByKw.replacedItems[0].id, eCoffeePref2.id);
      assert.ok(db.listEntries({ chapter: '04-knowledge' }).some((x) => x.id === eCoffeeKnow.id));
      db.close();
      console.log('PASS T19: P1 traitHints ignored/allowCustom & replaces exact-ID + escaped-wildcard + chapter-scoped');
    }

    // T20: P1 Savepoint Rollback Atomicity, Privacy Purge (VACUUM/WAL) & Corrupt Claude Settings Backup
    {
      const dir = freshDir('t20');
      const db = new SoulBookDB(dir).open();

      // 20a. Savepoint atomicity: mid-transaction failure rolls back completely (even inside nested reflect)
      const beforeCount = db.listEntries().length;
      assert.throws(() => {
        db._withTransaction(() => {
          db.write({ chapter: '02-prefs', title: 'RollbackMe', fact: '这条记录不应该被提交' });
          throw new Error('simulated mid-tx crash');
        });
      }, /simulated mid-tx crash/);
      assert.equal(db.listEntries().length, beforeCount, 'savepoint rollback must undo write cleanly');

      // 20b. Privacy purge removes plaintext from SQLite file & WAL after VACUUM + checkpoint
      const sentinel = 'SECRET_PURGE_SENTINEL_99481_XYZ';
      const secretEntry = db.write({ chapter: '02-prefs', title: 'Secret', fact: `机密信息 ${sentinel}` }).entry;
      const purgeRes = db.forget(secretEntry.id, { purge: true });
      assert.equal(purgeRes.ok, true);
      assert.equal(purgeRes.kind, 'purged');
      assert.equal(purgeRes.purged, true);
      db.close();
      const rawDbBytes = fs.readFileSync(path.join(dir, 'soulbook.db'));
      assert.equal(rawDbBytes.includes(Buffer.from(sentinel, 'utf8')), false, 'purged plaintext must not remain in soulbook.db');
      const walPath = path.join(dir, 'soulbook.db-wal');
      if (fs.existsSync(walPath)) {
        const rawWal = fs.readFileSync(walPath);
        assert.equal(rawWal.includes(Buffer.from(sentinel, 'utf8')), false, 'purged plaintext must not remain in WAL');
      }

      // 20c. Corrupt Claude settings.json is backed up and NEVER overwritten
      const fakeHome = freshDir('t20-home');
      const claudeDir = path.join(fakeHome, '.claude');
      fs.mkdirSync(claudeDir, { recursive: true });
      const corruptContent = '{ "theme": "dark", BROKEN_JSON_DO_NOT_OVERWRITE ';
      const settingsPath = path.join(claudeDir, 'settings.json');
      fs.writeFileSync(settingsPath, corruptContent, 'utf8');

      const rSetupCorrupt = await runCli(['setup', '--dir', path.join(fakeHome, 'book'), '--target', 'claude', '--home', fakeHome, '--json']);
      assert.equal(rSetupCorrupt.code, 1, 'setup must refuse and fail when Claude settings.json is corrupt');
      assert.equal(fs.readFileSync(settingsPath, 'utf8'), corruptContent, 'original corrupt settings.json must NOT be overwritten');
      const backups = fs.readdirSync(claudeDir).filter((f) => f.startsWith('settings.json.corrupt.') && f.endsWith('.bak'));
      assert.equal(backups.length, 1, 'corrupt settings.json must be backed up before refusing');

      console.log('PASS T20: P1 savepoint rollback atomicity, privacy purge (VACUUM/WAL) & corrupt settings.json backup');
    }

    console.log('\nALL 20 V2.1 INDUSTRIAL & SECURITY TESTS PASSED!');
  } finally {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
  }
}

main().catch((err) => {
  console.error('V2_TEST_FAIL:', err);
  process.exit(1);
});
