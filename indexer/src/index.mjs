/**
 * nostr indexer + fast query API + access control.
 *
 *  - Ingests events from the relay(s), classifies/derives, and stores:
 *      profiles + notes -> Meilisearch (instant search)
 *      engagement counts + recent-feed -> Redis (sub-ms reads)
 *      web-of-trust set -> Redis (consumed by the strfry write policy)
 *  - Serves /feed /counts /profile /thread /search for the frontend.
 *  - Access control: an Origin allowlist + API keys, stored in MariaDB and
 *    managed live from the admin website (/admin). Also exposes an
 *    access-controlled relay WebSocket proxy at /relay.
 */
import http from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import express from "express";
import Redis from "ioredis";
import mysql from "mysql2/promise";
import { MeiliSearch } from "meilisearch";
import { WebSocketServer, WebSocket } from "ws";
import { SimplePool, useWebSocketImplementation } from "nostr-tools/pool";

useWebSocketImplementation(WebSocket);

const __dirname = dirname(fileURLToPath(import.meta.url));
const env = process.env;
const PORT = Number(env.PORT || 8080);
const RELAYS = (env.INDEXER_RELAYS || "ws://relay:7777").split(",").map((s) => s.trim()).filter(Boolean);
const KINDS = (env.INDEXER_KINDS || "0,1,6,7,54,9735,10002").split(",").map(Number);
const OPERATORS = (env.OPERATOR_PUBKEYS || "").split(",").map((s) => s.trim()).filter(Boolean);
const WOT_MODE = env.WOT_MODE || "off";
const WOT_HOPS = Number(env.WOT_HOPS || 2);
const ADMIN_TOKEN = env.ADMIN_TOKEN || "";
const RELAY_WS_URL = env.RELAY_WS_URL || "ws://relay:7777";

const redis = new Redis(env.REDIS_URL || "redis://cache:6379");
const meili = new MeiliSearch({ host: env.MEILI_URL || "http://search:7700", apiKey: env.MEILI_MASTER_KEY });
const db = mysql.createPool({
  host: env.DB_HOST || "db",
  user: env.DB_USER,
  password: env.DB_PASSWORD,
  database: env.DB_NAME,
  waitForConnections: true,
  connectionLimit: 5,
});

const now = () => Math.floor(Date.now() / 1000);

// ── Access-control store (DB-backed, Redis-cached, admin-managed) ─────────────
async function seedAccess() {
  const seedOrigins = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const seedKeys = (env.API_KEYS || "").split(",").map((s) => s.trim()).filter(Boolean);
  for (const o of seedOrigins) {
    await db.query("INSERT IGNORE INTO allowed_origins(origin, created) VALUES (?,?)", [o, now()]);
  }
  for (const k of seedKeys) {
    await db.query("INSERT IGNORE INTO api_keys(api_key, label, created) VALUES (?,?,?)", [k, "seed", now()]);
  }
}
async function listOrigins() {
  const [rows] = await db.query("SELECT origin FROM allowed_origins ORDER BY created");
  return rows.map((r) => r.origin);
}
async function listKeys() {
  const [rows] = await db.query("SELECT api_key, label, created FROM api_keys ORDER BY created");
  return rows;
}
async function originAllowed(origin) {
  const all = await listOrigins();
  if (all.length === 0) return true; // unconfigured = open (dev)
  return !!origin && all.includes(origin);
}
async function keyValid(key) {
  const all = await listKeys();
  if (all.length === 0) return true; // unconfigured = open (dev)
  return !!key && all.some((r) => r.api_key === key);
}

// ── HTTP API ──────────────────────────────────────────────────────────────────
const app = express();
app.use(express.json());

// CORS honoring the (dynamic) allowlist.
app.use(async (req, res, next) => {
  const origin = req.headers.origin;
  if (origin && (await originAllowed(origin))) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-API-Key, Authorization");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  }
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

const adminAuth = (req, res, next) => {
  const tok = (req.headers.authorization || "").replace(/^Bearer\s+/i, "") || req.headers["x-admin-token"];
  if (!ADMIN_TOKEN || tok !== ADMIN_TOKEN) return res.status(401).json({ error: "unauthorized" });
  next();
};

// API access control for the public query endpoints.
const apiAuth = async (req, res, next) => {
  const origin = req.headers.origin;
  if (origin && !(await originAllowed(origin))) return res.status(403).json({ error: "origin not allowed" });
  const key = req.headers["x-api-key"] || req.query.apikey || (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!(await keyValid(key))) return res.status(401).json({ error: "invalid api key" });
  next();
};

app.get("/health", (_req, res) => res.json({ status: "ok", relays: RELAYS }));

// Admin website + admin API
app.get("/admin", (_req, res) => res.sendFile(join(__dirname, "..", "public", "admin.html")));
app.get("/admin/api/config", adminAuth, async (_req, res) =>
  res.json({ origins: await listOrigins(), keys: await listKeys(), wot: { mode: WOT_MODE, operators: OPERATORS } }),
);
app.post("/admin/api/origins", adminAuth, async (req, res) => {
  const origin = String(req.body?.origin || "").trim();
  if (!origin) return res.status(400).json({ error: "origin required" });
  await db.query("INSERT IGNORE INTO allowed_origins(origin, created) VALUES (?,?)", [origin, now()]);
  res.json({ origins: await listOrigins() });
});
app.delete("/admin/api/origins", adminAuth, async (req, res) => {
  await db.query("DELETE FROM allowed_origins WHERE origin=?", [String(req.body?.origin || "")]);
  res.json({ origins: await listOrigins() });
});
app.post("/admin/api/keys", adminAuth, async (req, res) => {
  const key = String(req.body?.key || "").trim() || cryptoKey();
  await db.query("INSERT IGNORE INTO api_keys(api_key, label, created) VALUES (?,?,?)", [key, String(req.body?.label || ""), now()]);
  res.json({ keys: await listKeys(), created: key });
});
app.delete("/admin/api/keys", adminAuth, async (req, res) => {
  await db.query("DELETE FROM api_keys WHERE api_key=?", [String(req.body?.key || "")]);
  res.json({ keys: await listKeys() });
});

// Public query API (fast reads)
app.get("/feed", apiAuth, async (req, res) => {
  const limit = Math.min(Number(req.query.limit || 50), 200);
  const until = Number(req.query.until || now());
  const ids = await redis.zrevrangebyscore("feed:notes", until, "-inf", "LIMIT", 0, limit);
  const events = (await Promise.all(ids.map((id) => redis.get(`event:${id}`)))).filter(Boolean).map(JSON.parse);
  res.json({ events });
});
app.get("/counts", apiAuth, async (req, res) => {
  const ids = String(req.query.ids || req.query.id || "").split(",").map((s) => s.trim()).filter(Boolean);
  const counts = {};
  for (const id of ids) {
    const [likes, reposts, replies, zaps] = await redis.mget(
      `c:${id}:likes`, `c:${id}:reposts`, `c:${id}:replies`, `c:${id}:zaps`,
    );
    counts[id] = { likes: +likes || 0, reposts: +reposts || 0, replies: +replies || 0, zaps: +zaps || 0 };
  }
  res.json({ counts });
});
app.get("/profile", apiAuth, async (req, res) => {
  const raw = await redis.get(`profile:${req.query.pubkey}`);
  res.json(raw ? JSON.parse(raw) : null);
});
app.get("/thread", apiAuth, async (req, res) => {
  const ids = await redis.zrange(`thread:${req.query.id}`, 0, -1);
  const events = (await Promise.all(ids.map((id) => redis.get(`event:${id}`)))).filter(Boolean).map(JSON.parse);
  res.json({ events });
});
app.get("/search", apiAuth, async (req, res) => {
  const q = String(req.query.q || "");
  const r = await meili.index("notes").search(q, { limit: Math.min(Number(req.query.limit || 30), 100) });
  // Return full stored events (with tags/sig), not just the search docs.
  const events = (await Promise.all(r.hits.map((h) => redis.get(`event:${h.id}`)))).filter(Boolean).map(JSON.parse);
  res.json({ events });
});

function cryptoKey() {
  return [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ── Relay WebSocket proxy (access-controlled single entrypoint) ───────────────
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", async (req, socket, head) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname !== "/relay") return socket.destroy();
  const origin = req.headers.origin;
  const key = url.searchParams.get("apikey");
  if ((origin && !(await originAllowed(origin))) || !(await keyValid(key))) {
    socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (client) => {
    const upstream = new WebSocket(RELAY_WS_URL);
    const queue = [];
    upstream.on("open", () => queue.forEach((m) => upstream.send(m)));
    client.on("message", (m) => (upstream.readyState === 1 ? upstream.send(m) : queue.push(m)));
    upstream.on("message", (m) => client.readyState === 1 && client.send(m.toString()));
    const close = () => { try { client.close(); } catch {} try { upstream.close(); } catch {} };
    client.on("close", close); upstream.on("close", close); upstream.on("error", close); client.on("error", close);
  });
});

// ── Ingestion ────────────────────────────────────────────────────────────────
const pool = new SimplePool();
const contacts = new Map(); // pubkey -> Set(follows)  (from kind:3, for WoT)

function firstETag(ev) {
  const t = [...ev.tags].reverse().find((t) => t[0] === "e" && t[1]);
  return t?.[1];
}

async function handleEvent(ev) {
  await redis.set(`event:${ev.id}`, JSON.stringify(ev), "EX", 60 * 60 * 24 * 14);
  switch (ev.kind) {
    case 0:
      await redis.set(`profile:${ev.pubkey}`, JSON.stringify(ev));
      try { await meili.index("profiles").addDocuments([{ pubkey: ev.pubkey, content: ev.content }]); } catch {}
      break;
    case 1:
    case 54: {
      await redis.zadd("feed:notes", ev.created_at, ev.id);
      const parent = firstETag(ev);
      if (parent) { await redis.zadd(`thread:${parent}`, ev.created_at, ev.id); await redis.incr(`c:${parent}:replies`); }
      try {
        await meili.index("notes").addDocuments([
          { id: ev.id, pubkey: ev.pubkey, content: ev.content, created_at: ev.created_at, kind: ev.kind },
        ]);
      } catch {}
      break;
    }
    case 7: { const t = firstETag(ev); if (t) await redis.incr(`c:${t}:likes`); break; }
    case 6: { const t = firstETag(ev); if (t) await redis.incr(`c:${t}:reposts`); break; }
    case 9735: { const t = firstETag(ev); if (t) await redis.incr(`c:${t}:zaps`); break; }
    case 3:
      contacts.set(ev.pubkey, new Set(ev.tags.filter((t) => t[0] === "p" && t[1]).map((t) => t[1])));
      break;
  }
}

// Recompute the web-of-trust allow set (BFS from operators) into Redis.
async function recomputeWot() {
  if (WOT_MODE === "off" || OPERATORS.length === 0) return;
  const allow = new Set(OPERATORS);
  let frontier = new Set(OPERATORS);
  for (let hop = 0; hop < WOT_HOPS; hop++) {
    const next = new Set();
    for (const pk of frontier) for (const f of contacts.get(pk) || []) if (!allow.has(f)) { allow.add(f); next.add(f); }
    frontier = next;
    if (!frontier.size) break;
  }
  const pipe = redis.pipeline();
  pipe.del("wot:allow");
  for (const pk of allow) pipe.sadd("wot:allow", pk);
  await pipe.exec();
  console.log(`[wot] allow set: ${allow.size} pubkeys`);
}

async function ensureIndexes() {
  try {
    await meili.createIndex("notes", { primaryKey: "id" }).catch(() => {});
    await meili.createIndex("profiles", { primaryKey: "pubkey" }).catch(() => {});
    await meili.index("notes").updateSearchableAttributes(["content"]).catch(() => {});
  } catch (e) { console.warn("[meili] index setup deferred:", e?.message); }
}

async function main() {
  await seedAccess().catch((e) => console.warn("[access] seed:", e?.message));
  await ensureIndexes();
  server.listen(PORT, () => console.log(`[indexer] API on :${PORT}, relays=${RELAYS.join(",")}`));

  pool.subscribeMany(RELAYS, [{ kinds: KINDS }], {
    onevent: (ev) => handleEvent(ev).catch((e) => console.warn("[ingest]", e?.message)),
  });

  setInterval(() => recomputeWot().catch(() => {}), 60_000);
  setTimeout(() => recomputeWot().catch(() => {}), 10_000);
}

main().catch((e) => { console.error(e); process.exit(1); });
