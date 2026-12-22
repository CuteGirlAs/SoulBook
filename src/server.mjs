import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { SoulBookDB } from "./db.mjs";
import { importSource } from "./importer.mjs";
import { learnTopic, fetchPublicUrl } from "./web-learn.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VERSION = "2.1.0";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const OPENAPI_PATH = path.join(__dirname, "..", "openapi.json");

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    const onData = (chunk) => {
      size += chunk.length;
      if (size > limit) {
        req.removeListener("data", onData);
        // Drain remaining bytes so the response can flush cleanly.
        req.resume();
        reject(new HttpError(413, `Request body exceeds ${limit} bytes`));
        return;
      }
      chunks.push(chunk);
    };
    req.on("data", onData);
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", (err) => reject(err));
  });
}

async function parseJsonBody(req) {
  const raw = await readBody(req);
  if (!raw || !raw.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, "Invalid JSON body");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "Request body must be a JSON object");
  }
  return parsed;
}

function timingSafeEqualStr(a, b) {
  const ha = crypto.createHash("sha256").update(String(a ?? ""), "utf8").digest();
  const hb = crypto.createHash("sha256").update(String(b ?? ""), "utf8").digest();
  return crypto.timingSafeEqual(ha, hb);
}

function checkAuth(req, token) {
  if (!token || typeof token !== "string") return false;
  const header = req.headers["authorization"];
  if (typeof header !== "string") return false;
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!m) return false;
  return timingSafeEqualStr(m[1], token);
}

function parseHostHeader(hostHeader) {
  if (typeof hostHeader !== "string" || !hostHeader.trim()) return null;
  const raw = hostHeader.trim().toLowerCase();
  // Reject whitespace or trailing DNS root dots
  if (/\s/.test(raw)) return null;
  try {
    const u = new URL(`http://${raw}`);
    if (u.username || u.password || u.pathname !== "/" || u.search || u.hash) return null;
    if (u.hostname.endsWith(".")) return null;
    return { hostname: u.hostname, port: u.port ? Number(u.port) : 80 };
  } catch {
    return null;
  }
}

function checkHostAndOrigin(req, ctx) {
  const { allowedHosts, actualPort } = ctx;
  const parsedHost = parseHostHeader(req.headers["host"]);
  if (!parsedHost || !allowedHosts.has(parsedHost.hostname) || parsedHost.port !== actualPort) {
    throw new HttpError(403, "Forbidden: invalid Host header");
  }

  const origin = req.headers["origin"];
  if (origin !== undefined) {
    const rawOrigin = String(origin).trim();
    if (!rawOrigin || rawOrigin.toLowerCase() === "null") {
      throw new HttpError(403, "Forbidden: cross-site Origin rejected");
    }
    let u;
    try {
      u = new URL(rawOrigin);
    } catch {
      throw new HttpError(403, "Forbidden: malformed Origin header");
    }
    const oPort = u.port ? Number(u.port) : (u.protocol === "https:" ? 443 : 80);
    if (
      (u.protocol !== "http:" && u.protocol !== "https:") ||
      !allowedHosts.has(u.hostname.toLowerCase()) ||
      oPort !== actualPort
    ) {
      throw new HttpError(403, "Forbidden: cross-site Origin rejected");
    }
  }

  const method = (req.method || "GET").toUpperCase();
  const referer = req.headers["referer"];
  if (referer !== undefined && (method === "POST" || method === "PATCH" || method === "DELETE" || method === "PUT")) {
    let u;
    try {
      u = new URL(String(referer).trim());
    } catch {
      throw new HttpError(403, "Forbidden: malformed Referer header");
    }
    const rPort = u.port ? Number(u.port) : (u.protocol === "https:" ? 443 : 80);
    if (
      (u.protocol !== "http:" && u.protocol !== "https:") ||
      !allowedHosts.has(u.hostname.toLowerCase()) ||
      rPort !== actualPort
    ) {
      throw new HttpError(403, "Forbidden: cross-site Referer rejected");
    }
  }
}

function requireJsonContentType(req) {
  const ct = String(req.headers["content-type"] || "").trim().toLowerCase();
  const mediaType = ct.split(";")[0].trim();
  if (mediaType !== "application/json") {
    throw new HttpError(415, "Unsupported Media Type: Content-Type must be application/json");
  }
}

async function handle(req, res, ctx) {
  const { db, token } = ctx;
  const method = (req.method || "GET").toUpperCase();

  // Enforce Host & same-origin checks before everything else
  checkHostAndOrigin(req, ctx);

  // Reject cross-site CORS preflight cleanly (no permissive CORS headers)
  if (method === "OPTIONS") {
    throw new HttpError(405, "Method Not Allowed");
  }

  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const pathname = url.pathname;
  const query = url.searchParams;

  if (!checkAuth(req, token)) {
    sendJson(res, 401, { ok: false, error: "Unauthorized" });
    return;
  }

  if (method === "POST" || method === "PATCH") {
    requireJsonContentType(req);
  }

  // ---- Health ----
  if (method === "GET" && pathname === "/v1/health") {
    sendJson(res, 200, { ok: true, version: VERSION, stats: db.stats() });
    return;
  }

  // ---- OpenAPI spec ----
  if (method === "GET" && pathname === "/v1/openapi.json") {
    let data;
    try {
      data = fs.readFileSync(OPENAPI_PATH);
    } catch {
      throw new HttpError(404, "openapi.json not found");
    }
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": data.length,
    });
    res.end(data);
    return;
  }

  // ---- Prefix ----
  if (method === "GET" && pathname === "/v1/prefix") {
    const prefix = db.getFrozenPrefix();
    const chars = typeof prefix === "string" ? prefix.length : 0;
    sendJson(res, 200, { ok: true, prefix, chars });
    return;
  }

  if (method === "POST" && pathname === "/v1/prefix") {
    const prefix = db.refreshPrefix();
    sendJson(res, 200, { ok: true, prefix });
    return;
  }

  // ---- Route ----
  if (method === "POST" && pathname === "/v1/route") {
    const body = await parseJsonBody(req);
    const { query: q, topK, force, hybrid } = body;
    if (typeof q !== "string" || !q.trim()) {
      throw new HttpError(400, "Field 'query' is required and must be a non-empty string");
    }
    const useHybrid = Boolean(hybrid || process.env.SOULBOOK_EMBED_URL || process.env.OLLAMA_EMBED_MODEL);
    const result = useHybrid
      ? await db.routeHybrid(q, { topK, force })
      : db.route(q, { topK, force });
    sendJson(res, 200, result);
    return;
  }

  // ---- Embed (optional hybrid vector indexing) ----
  if (method === "POST" && pathname === "/v1/embed") {
    const body = await parseJsonBody(req);
    const { force = false, id } = body;
    const result = id
      ? await db.embedEntry(id)
      : await db.reindexEmbeddings({ force: Boolean(force) });
    if (!result.ok) throw new HttpError(400, result.message || "Embedding failed");
    sendJson(res, 200, result);
    return;
  }

  // ---- Entries: list ----
  if (method === "GET" && pathname === "/v1/entries") {
    const chapter = query.get("chapter") ?? undefined;
    const levelStr = query.get("level");
    const limitStr = query.get("limit");
    const level = levelStr == null ? undefined : Number(levelStr);
    const limit = limitStr == null ? undefined : Number(limitStr);
    if (level != null && !Number.isFinite(level)) {
      throw new HttpError(400, "Query param 'level' must be numeric");
    }
    if (limit != null && !Number.isFinite(limit)) {
      throw new HttpError(400, "Query param 'limit' must be numeric");
    }
    const items = db.listEntries({ chapter, level, limit });
    sendJson(res, 200, { ok: true, items });
    return;
  }

  // ---- Entries: write ----
  if (method === "POST" && pathname === "/v1/entries") {
    const body = await parseJsonBody(req);
    const { chapter, title, fact, tags, delta, replaces, source } = body;
    const result = db.write({ chapter, title, fact, tags, delta, replaces, source });
    sendJson(res, 200, result);
    return;
  }

  // ---- Entries: delete/forget ----
  if (method === "DELETE" && pathname.startsWith("/v1/entries/")) {
    const id = decodeURIComponent(pathname.slice("/v1/entries/".length)).trim();
    if (!id) throw new HttpError(400, "Entry id is required");
    const hard = query.get("hard") === "1" || query.get("hard") === "true";
    const purge = query.get("purge") === "1" || query.get("purge") === "true";
    const result = db.forget(id, { hard, purge });
    if (!result.ok) throw new HttpError(404, result.message || "Entry not found");
    sendJson(res, 200, result);
    return;
  }

  // ---- Preset: get / switch ----
  if (method === "GET" && pathname === "/v1/preset") {
    sendJson(res, 200, {
      ok: true,
      preset: db.getPreset(),
      traits: db.view("traits"),
      available: ["assistant", "engineer", "companion"],
    });
    return;
  }

  if (method === "POST" && pathname === "/v1/preset") {
    const body = await parseJsonBody(req);
    const { preset, reason } = body;
    if (typeof preset !== "string" || !preset.trim()) {
      throw new HttpError(400, "Field 'preset' is required");
    }
    try {
      const result = db.applyPreset(preset.trim(), { reason });
      sendJson(res, 200, result);
    } catch (err) {
      throw new HttpError(400, err?.message ?? String(err));
    }
    return;
  }

  // ---- Traits: view ----
  if (method === "GET" && pathname === "/v1/traits") {
    const stats = db.stats();
    const view = db.view("traits");
    sendJson(res, 200, { ok: true, preset: stats.preset, traits: stats.traits, view });
    return;
  }

  // ---- Traits: tune ----
  if (method === "PATCH" && pathname === "/v1/traits") {
    const body = await parseJsonBody(req);
    const { changes, reason, allowCustom } = body;
    const result = db.tune({ changes, reason, allowCustom: Boolean(allowCustom) });
    sendJson(res, 200, result);
    return;
  }

  // ---- Rollback ----
  if (method === "POST" && pathname === "/v1/rollback") {
    const body = await parseJsonBody(req);
    const { snapshotId = "" } = body;
    const result = db.rollback(snapshotId);
    sendJson(res, 200, result);
    return;
  }

  // ---- Dream ----
  if (method === "POST" && pathname === "/v1/dream") {
    const body = await parseJsonBody(req);
    const { decayDays, dryRun } = body;
    const result = db.dream({ decayDays, dryRun });
    sendJson(res, 200, result);
    return;
  }

  // ---- Import ----
  if (method === "POST" && pathname === "/v1/import") {
    const body = await parseJsonBody(req);
    const { inputPath, format, mode, dryRun, maxChunks, allowCustomTraits } = body;
    if (typeof inputPath !== "string" || !inputPath) {
      throw new HttpError(400, "Field 'inputPath' is required");
    }
    const result = await importSource(db, inputPath, {
      format,
      mode,
      dryRun,
      maxChunks,
      allowCustomTraits: Boolean(allowCustomTraits),
    });
    sendJson(res, result?.ok ? 200 : 400, result);
    return;
  }

  // ---- Ingest ----
  if (method === "POST" && pathname === "/v1/ingest") {
    const body = await parseJsonBody(req);
    const { entries, source, traitHints, allowCustomTraits } = body;
    if (!Array.isArray(entries)) {
      throw new HttpError(400, "Field 'entries' must be an array");
    }
    const result = db.ingestBatch(entries, { source });
    if (traitHints) {
      const changes = Array.isArray(traitHints)
        ? traitHints
        : (traitHints.changes ?? traitHints);
      const reason = Array.isArray(traitHints)
        ? (source ?? "ingest")
        : (traitHints.reason ?? source ?? "ingest");
      const tuned = db.tune({
        changes,
        reason,
        allowCustom: Boolean(allowCustomTraits),
      });
      sendJson(res, 200, { ...result, tuned });
      return;
    }
    sendJson(res, 200, result);
    return;
  }

  // ---- Learn ----
  if (method === "POST" && pathname === "/v1/learn") {
    const body = await parseJsonBody(req);
    const { query: q, url: targetUrl, scope } = body;
    if (!q && !targetUrl) {
      throw new HttpError(400, "Provide either 'query' or 'url'");
    }
    const result = targetUrl
      ? await fetchPublicUrl(targetUrl, { scope })
      : await learnTopic(q, { scope });
    sendJson(res, 200, result);
    return;
  }

  // ---- Export ----
  if (method === "GET" && pathname === "/v1/export") {
    const format = query.get("format") ?? "json";
    if (format !== "json" && format !== "md") {
      throw new HttpError(400, "Query param 'format' must be 'json' or 'md'");
    }
    const data = db.exportData({ format });
    if (format === "md") {
      sendJson(res, 200, { ok: true, format: "md", markdown: data });
    } else {
      sendJson(res, 200, { ok: true, format: "json", data });
    }
    return;
  }

  throw new HttpError(404, `Not found: ${method} ${pathname}`);
}

async function handleSafely(req, res, ctx) {
  try {
    await handle(req, res, ctx);
  } catch (err) {
    if (res.headersSent) {
      try { res.end(); } catch {}
      return;
    }
    if (err instanceof HttpError) {
      sendJson(res, err.status, { ok: false, error: err.message });
      return;
    }
    console.error("[soulbook] Unhandled request error:", err);
    sendJson(res, 500, { ok: false, error: "Internal server error" });
  }
}

export async function startServer({
  db,
  dir,
  host = "127.0.0.1",
  port = 3847,
  token = "",
} = {}) {
  const normalizedHost = String(host || "127.0.0.1").trim().toLowerCase();
  const isLoopback = LOOPBACK_HOSTS.has(normalizedHost);
  let effectiveToken = typeof token === "string" ? token.trim() : "";
  let generatedToken = false;

  if (!effectiveToken) {
    if (!isLoopback) {
      throw new Error(
        `Refusing to bind non-loopback host "${host}" without --token authentication. Pass --token <secret> to protect local memory & file endpoints.`
      );
    }
    effectiveToken = crypto.randomBytes(24).toString("hex");
    generatedToken = true;
  }

  let instance = db;
  const ownedDb = !instance;
  if (!instance) {
    if (!dir) {
      throw new Error("startServer requires either 'db' or 'dir'");
    }
    instance = new SoulBookDB(dir);
  }

  const allowedHosts = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
  if (!isLoopback && normalizedHost && normalizedHost !== "0.0.0.0" && normalizedHost !== "::") {
    allowedHosts.add(normalizedHost);
  }

  const ctx = { db: instance, token: effectiveToken, allowedHosts, actualPort: Number(port) || 3847 };

  const server = http.createServer((req, res) => {
    handleSafely(req, res, ctx).catch((err) => {
      console.error("[soulbook] Fatal handler error:", err);
      if (!res.headersSent) {
        try {
          sendJson(res, 500, { ok: false, error: "Internal server error" });
        } catch {}
      } else {
        try { res.end(); } catch {}
      }
    });
  });

  await new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once("error", onError);
    server.listen(port, host, () => {
      server.removeListener("error", onError);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = addr && typeof addr === "object" ? addr.port : port;
  ctx.actualPort = actualPort;
  const url = `http://${host}:${actualPort}`;

  const close = () =>
    new Promise((resolve, reject) => {
      server.close((err) => {
        if (ownedDb) {
          try { instance.close(); } catch {}
        }
        if (err) reject(err);
        else resolve();
      });
    });

  return { server, url, token: effectiveToken, generatedToken, close };
}
