/**
 * SoulBook Optional Zero-Dependency Embedding Client
 *
 * Opt-in only: stays 100% dormant (zero network, zero latency) unless explicitly configured via:
 *   - SOULBOOK_EMBED_URL   (e.g. http://127.0.0.1:11434/api/embed or https://api.openai.com/v1/embeddings)
 *   - SOULBOOK_EMBED_MODEL (e.g. nomic-embed-text, bge-m3, text-embedding-3-small)
 *   - SOULBOOK_EMBED_KEY   (optional Bearer token; falls back to OPENAI_API_KEY only when URL/model is set)
 *   - OLLAMA_EMBED_MODEL   (shorthand for local Ollama at OLLAMA_HOST or http://127.0.0.1:11434/api/embed)
 */

export function resolveEmbedConfig(overrides = {}) {
  const url = String(
    overrides.url ??
      process.env.SOULBOOK_EMBED_URL ??
      (process.env.OLLAMA_EMBED_MODEL
        ? `${(process.env.OLLAMA_HOST || "http://127.0.0.1:11434").replace(/\/+$/, "")}/api/embed`
        : "")
  ).trim();

  const model = String(
    overrides.model ??
      process.env.SOULBOOK_EMBED_MODEL ??
      process.env.OLLAMA_EMBED_MODEL ??
      ""
  ).trim();

  const apiKey = String(
    overrides.apiKey ??
      process.env.SOULBOOK_EMBED_KEY ??
      (url && !/127\.0\.0\.1|localhost/i.test(url) ? (process.env.OPENAI_API_KEY || "") : "")
  ).trim();

  const timeoutMs = Number(overrides.timeoutMs ?? process.env.SOULBOOK_EMBED_TIMEOUT_MS ?? 8000);

  if (!url) return null;
  const isOllama = /\/api\/embed(dings)?\/?$/i.test(url);
  return {
    url,
    model: model || (isOllama ? "nomic-embed-text" : "text-embedding-3-small"),
    apiKey,
    isOllama,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 8000,
  };
}

export function normalizeVector(arr) {
  const vec = arr instanceof Float32Array ? new Float32Array(arr) : Float32Array.from(arr || []);
  let norm = 0;
  for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm);
  if (norm > 0) {
    for (let i = 0; i < vec.length; i++) vec[i] /= norm;
  }
  return vec;
}

export function packVector(vec) {
  const f32 = vec instanceof Float32Array ? vec : normalizeVector(vec);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

export function unpackVector(buf) {
  if (!buf) return null;
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (u8.byteLength === 0 || u8.byteLength % 4 !== 0) return null;
  const copy = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
  return new Float32Array(copy);
}

export function dotSimilarity(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

export async function embedTexts(texts, overrides = {}) {
  const cfg = resolveEmbedConfig(overrides);
  if (!cfg) {
    throw new Error("Embedding provider not configured (set SOULBOOK_EMBED_URL or OLLAMA_EMBED_MODEL)");
  }
  const inputs = (Array.isArray(texts) ? texts : [texts]).map((t) => String(t ?? "").trim());
  if (inputs.length === 0) return { model: cfg.model, vectors: [] };

  const headers = { "Content-Type": "application/json" };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);

  try {
    // Legacy Ollama /api/embeddings accepts single `prompt`
    if (/\/api\/embeddings\/?$/i.test(cfg.url)) {
      const vectors = [];
      for (const prompt of inputs) {
        const res = await fetch(cfg.url, {
          method: "POST",
          headers,
          body: JSON.stringify({ model: cfg.model, prompt }),
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`Embedding HTTP ${res.status}: ${await res.text().catch(() => "")}`);
        const data = await res.json();
        if (!Array.isArray(data?.embedding)) throw new Error("Invalid Ollama /api/embeddings response");
        vectors.push(normalizeVector(data.embedding));
      }
      return { model: cfg.model, vectors };
    }

    // Standard OpenAI /v1/embeddings & modern Ollama /api/embed both accept { model, input: [...] }
    const res = await fetch(cfg.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: cfg.model, input: inputs }),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Embedding HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
    }
    const data = await res.json();

    let rawList = null;
    if (Array.isArray(data?.data)) {
      rawList = data.data
        .slice()
        .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
        .map((d) => d.embedding);
    } else if (Array.isArray(data?.embeddings)) {
      rawList = data.embeddings;
    } else if (Array.isArray(data?.embedding)) {
      rawList = [data.embedding];
    }

    if (!rawList || rawList.length !== inputs.length) {
      throw new Error("Embedding response vector count mismatch");
    }

    return {
      model: data?.model || cfg.model,
      vectors: rawList.map((v) => normalizeVector(v)),
    };
  } finally {
    clearTimeout(timer);
  }
}
