"use strict";

require("dotenv").config();
const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const http = require("http");
const { Pool } = require("pg");

const connectionString = process.env.DATABASE_URL || process.env.NEON_DATABASE_URL || process.env.POSTGRES_URL;
const neonPool = connectionString ? new Pool({ connectionString, ssl: { rejectUnauthorized: false }, max: 3, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000 }) : null;
const app = express();
const PORT = Number(process.env.PORT || 3100);
const ROOT = path.join(__dirname, "public");
const DATA = path.join(__dirname, "data");
const BANNER = path.resolve(__dirname, "..", "docs", "SLBANNER.png");
const startedAt = Date.now();
const dbPath = process.env.SL_DB_PATH || path.resolve(__dirname, "../bot/users.json");
const auditPath = process.env.SL_AUDIT_LOG_PATH || path.join(DATA, "audit.jsonl");
const applicationsPath = process.env.SL_APPLICATIONS_PATH || path.join(DATA, "applications.json");

app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(express.json({ limit: "32kb" }));
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  next();
});

app.use((req, res, next) => {
  const hostname = String(req.hostname || "").toLowerCase();
  if (hostname.split(".")[0] !== "verify") return next();

  const upstreamValue = process.env.ROBLOX_VERIFY_UPSTREAM;
  if (!upstreamValue) return res.status(503).send("Roblox verification upstream is not configured.");

  let upstream;
  try {
    upstream = new URL(upstreamValue);
    if (upstream.protocol !== "http:") throw new Error("The Railway private upstream must use HTTP.");
  } catch {
    return res.status(503).send("Roblox verification upstream is invalid.");
  }

  const headers = { ...req.headers, host: upstream.host };
  delete headers.connection;
  const proxy = http.request({
    hostname: upstream.hostname,
    port: Number(upstream.port || 80),
    method: req.method,
    path: req.originalUrl,
    headers
  }, upstreamResponse => {
    res.writeHead(upstreamResponse.statusCode || 502, upstreamResponse.headers);
    upstreamResponse.pipe(res);
  });

  proxy.on("error", error => {
    console.error("Roblox verification proxy failed:", error.message);
    if (!res.headersSent) res.status(502).send("Roblox verification service is unavailable.");
    else res.destroy(error);
  });
  req.pipe(proxy);
});

function defaultDb() {
  return { teams: {}, settings: { robloxLinks: {}, applications: {}, activeApplications: {}, applicationReviews: {} } };
}
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}
function readJsonLines(file) {
  try { return fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)); }
  catch { return []; }
}
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp-" + process.pid + "-" + Date.now();
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
function externalData(name) {
  const configured = process.env["SL_" + name.toUpperCase() + "_FILE"];
  return readJson(configured || path.join(DATA, name + ".json"), []);
}
async function loadDb() {
  if (neonPool) {
    const result = await neonPool.query("SELECT content FROM ngf_bot_state_files WHERE name = $1", ["users.json"]);
    return result.rows[0] ? JSON.parse(result.rows[0].content) : defaultDb();
  }
  return readJson(dbPath, defaultDb());
}
async function getPlatformData(key) {
  if (!neonPool) return externalData(key);
  const result = await neonPool.query("SELECT payload FROM ngf_platform_data WHERE key = $1", [key]);
  return result.rows[0] ? result.rows[0].payload : [];
}
async function appendAudit(event) {
  const entry = { timestamp: new Date().toISOString(), ...event };
  if (neonPool) {
    await neonPool.query("INSERT INTO ngf_platform_audit (created_at, payload) VALUES ($1, $2::jsonb)", [entry.timestamp, JSON.stringify(entry)]);
    return;
  }
  fs.mkdirSync(path.dirname(auditPath), { recursive: true });
  fs.appendFileSync(auditPath, JSON.stringify(entry) + "\n", { mode: 0o600 });
}
async function getAudit(limit) {
  if (neonPool) {
    const result = await neonPool.query("SELECT payload FROM ngf_platform_audit ORDER BY id DESC LIMIT $1", [limit]);
    return result.rows.map(row => row.payload);
  }
  return readJsonLines(auditPath).slice(-limit).reverse();
}
async function initializeDatabase() {
  if (!neonPool) {
    console.warn("DATABASE_URL is not configured; platform data will use local files and will not survive container replacement.");
    return;
  }

  await neonPool.query(
    "CREATE TABLE IF NOT EXISTS ngf_bot_state_files (name TEXT PRIMARY KEY, content TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());" +
    "CREATE TABLE IF NOT EXISTS ngf_platform_applications (id TEXT PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL, payload JSONB NOT NULL);" +
    "CREATE INDEX IF NOT EXISTS ngf_platform_applications_created_at_idx ON ngf_platform_applications (created_at DESC);" +
    "CREATE TABLE IF NOT EXISTS ngf_platform_audit (id BIGSERIAL PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL, payload JSONB NOT NULL);" +
    "CREATE INDEX IF NOT EXISTS ngf_platform_audit_created_at_idx ON ngf_platform_audit (created_at DESC);" +
    "CREATE TABLE IF NOT EXISTS ngf_platform_data (key TEXT PRIMARY KEY, payload JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());"
  );

  await neonPool.query(
    "INSERT INTO ngf_bot_state_files (name, content) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING",
    ["users.json", JSON.stringify(defaultDb())]
  );

  const appCount = await neonPool.query("SELECT COUNT(*)::int AS count FROM ngf_platform_applications");
  if (appCount.rows[0].count === 0) {
    const oldApplications = readJson(applicationsPath, []);
    for (const application of Array.isArray(oldApplications) ? oldApplications : []) {
      if (!application || !application.id) continue;
      await neonPool.query(
        "INSERT INTO ngf_platform_applications (id, created_at, payload) VALUES ($1, $2, $3::jsonb) ON CONFLICT (id) DO NOTHING",
        [String(application.id), application.createdAt || new Date().toISOString(), JSON.stringify(application)]
      );
    }
  }

  const auditCount = await neonPool.query("SELECT COUNT(*)::int AS count FROM ngf_platform_audit");
  if (auditCount.rows[0].count === 0) {
    for (const entry of readJsonLines(auditPath)) {
      const timestamp = entry.timestamp && !Number.isNaN(Date.parse(entry.timestamp)) ? entry.timestamp : new Date().toISOString();
      await neonPool.query(
        "INSERT INTO ngf_platform_audit (created_at, payload) VALUES ($1, $2::jsonb)",
        [timestamp, JSON.stringify(entry)]
      );
    }
  }

  for (const key of ["matches", "standings", "players"]) {
    const existing = await neonPool.query("SELECT 1 FROM ngf_platform_data WHERE key = $1", [key]);
    if (existing.rowCount) continue;
    const configured = process.env["SL_" + key.toUpperCase() + "_FILE"];
    const initial = readJson(configured || path.join(DATA, key + ".json"), []);
    await neonPool.query(
      "INSERT INTO ngf_platform_data (key, payload) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO NOTHING",
      [key, JSON.stringify(initial)]
    );
  }

  console.log("Platform PostgreSQL schema is ready.");
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const aa = Buffer.from(a), bb = Buffer.from(b);
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
function auth(req, res, next) {
  if (process.env.SL_PRIVATE_UI_ENABLED !== "true") return res.status(503).send("Private NextGen Football UI is disabled.");
  const user = process.env.SL_ADMIN_USERNAME;
  const pass = process.env.SL_ADMIN_PASSWORD;
  if (!user || !pass) return res.status(503).send("Admin authentication is not configured.");
  const header = req.headers.authorization || "";
  const encoded = header.startsWith("Basic ") ? header.slice(6) : "";
  let suppliedUser = "", suppliedPass = "";
  try {
    const decoded = Buffer.from(encoded, "base64").toString("utf8");
    const i = decoded.indexOf(":");
    if (i >= 0) { suppliedUser = decoded.slice(0, i); suppliedPass = decoded.slice(i + 1); }
  } catch {}
  if (!safeEqual(suppliedUser, user) || !safeEqual(suppliedPass, pass)) {
    res.setHeader("WWW-Authenticate", 'Basic realm="NextGen Football Admin", charset="UTF-8"');
    return res.status(401).send("Authentication required.");
  }
  next();
}
async function discordRequest(pathname, options = {}) {
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) throw new Error("Discord adapter is not configured");
  const response = await fetch("https://discord.com/api/v10" + pathname, {
    ...options,
    headers: { Authorization: "Bot " + token, "Content-Type": "application/json", ...(options.headers || {}) }
  });
  if (!response.ok) throw new Error("Discord API " + response.status);
  return response.json();
}
let discordCache = { expires: 0, roles: [], members: [] };
async function discordGuildData() {
  const guildId = process.env.SL_DISCORD_GUILD_ID;
  if (!guildId || !process.env.DISCORD_BOT_TOKEN) return null;
  if (discordCache.expires > Date.now()) return discordCache;
  const roles = await discordRequest("/guilds/" + guildId + "/roles");
  const members = [];
  let after = "0";
  for (let page = 0; page < 10; page++) {
    const batch = await discordRequest("/guilds/" + guildId + "/members?limit=1000&after=" + after);
    members.push(...batch);
    if (batch.length < 1000) break;
    after = batch[batch.length - 1].user.id;
  }
  discordCache = { expires: Date.now() + 30000, roles, members };
  return discordCache;
}
function findRobloxLinks(db, discordId) {
  const result = [];
  for (const [guildId, links] of Object.entries(db.settings?.robloxLinks || {})) {
    if (discordId && links?.[discordId]) result.push({ guildId, ...links[discordId] });
    else for (const [userId, link] of Object.entries(links || {})) {
      if (link?.robloxId === discordId || link?.roblox_id === discordId || link?.id === discordId) result.push({ guildId, discordId: userId, ...link });
    }
  }
  return result;
}
async function buildTeams() {
  const db = await loadDb();
  const guild = await discordGuildData().catch(() => null);
  const roles = guild?.roles || [];
  const members = guild?.members || [];
  return Object.entries(db.teams || {}).map(([roleId, team]) => {
    const role = roles.find(item => item.id === roleId);
    const roster = members.filter(member => Array.isArray(member.roles) && member.roles.includes(roleId))
      .map(member => ({ id: member.user.id, username: member.user.username, globalName: member.user.global_name || null }));
    return { id: roleId, name: role?.name || "Team " + roleId, color: role?.color || 0, managerId: team.managerid || null, staff: team.staff || {}, roster, rosterCount: roster.length, status: team.managerid ? "active" : "frozen" };
  });
}
function sendPage(name, res) {
  const file = path.join(ROOT, name);
  let html;
  try { html = fs.readFileSync(file, "utf8"); } catch { return res.status(404).send("Page not found."); }
  if (!html.includes('href="/theme.css"')) html = html.replace("</head>", '<link rel="stylesheet" href="/theme.css"></head>');
  return res.type("html").send(html);
}
function readJsonLinesFallback(file, limit) {
  return readJsonLines(file).slice(-limit).reverse();
}

app.get("/SLBANNER.png", (_req, res) => res.sendFile(BANNER));
app.get("/theme.css", (_req, res) => res.sendFile(path.join(ROOT, "theme.css")));
app.get("/health", (_req, res) => res.json({ ok: true, service: "nextgen-platform", uptime: Math.floor((Date.now() - startedAt) / 1000) }));
app.get("/api/v1", (_req, res) => res.json({ name: "NextGen Football API", version: "v1", status: "live", endpoints: ["/api/v1/teams", "/api/v1/players", "/api/v1/matches", "/api/v1/standings", "/api/v1/roblox/:id", "/api/v1/discord/:id", "/api/v1/health"] }));
app.get("/api/v1/health", async (_req, res) => {
  try {
    if (neonPool) await neonPool.query("SELECT 1");
    res.json({ ok: true, version: "v1", dataSource: neonPool ? "neon-postgresql" : "local-file" });
  } catch {
    res.status(503).json({ ok: false, version: "v1", dataSource: "neon-postgresql" });
  }
});
app.get("/api/v1/teams", async (_req, res) => {
  try { res.json({ data: await buildTeams(), meta: { source: "discord+bot-database", wired: true } }); }
  catch (error) { console.error(error); res.status(503).json({ error: "data_unavailable" }); }
});
app.get("/api/v1/players", async (_req, res) => {
  try {
    const teams = await buildTeams();
    const players = teams.flatMap(team => team.roster.map(player => ({ ...player, teamId: team.id, teamName: team.name, role: player.id === team.managerId ? "manager" : "player" })));
    res.json({ data: players, meta: { source: "discord+bot-database", wired: true } });
  } catch { res.json({ data: await getPlatformData("players"), meta: { source: "configured-file", wired: false } }); }
});
app.get("/api/v1/matches", async (_req, res) => {
  try { res.json({ data: await getPlatformData("matches"), meta: { source: neonPool ? "neon-postgresql" : "configured-file", wired: true } }); }
  catch { res.status(503).json({ error: "data_unavailable" }); }
});
app.get("/api/v1/standings", async (_req, res) => {
  try { res.json({ data: await getPlatformData("standings"), meta: { source: neonPool ? "neon-postgresql" : "configured-file", wired: true } }); }
  catch { res.status(503).json({ error: "data_unavailable" }); }
});
app.get("/api/v1/roblox/:id", async (req, res) => {
  try {
    const links = findRobloxLinks(await loadDb(), req.params.id);
    if (!links.length) return res.status(404).json({ error: "not_found" });
    res.json({ data: links });
  } catch { res.status(503).json({ error: "database_unavailable" }); }
});
app.get("/api/v1/discord/:id", async (req, res) => {
  try {
    const guild = await discordGuildData();
    const member = guild?.members.find(item => item.user.id === req.params.id);
    const links = findRobloxLinks(await loadDb(), req.params.id);
    if (!member && !links.length) return res.status(404).json({ error: "not_found" });
    res.json({ data: { discord: member ? { id: member.user.id, username: member.user.username, globalName: member.user.global_name || null } : null, roblox: links } });
  } catch { res.status(503).json({ error: "discord_unavailable" }); }
});

const rate = new Map();
function limited(ip) {
  const now = Date.now();
  const row = rate.get(ip) || { at: now, count: 0 };
  if (now - row.at > 60000) { row.at = now; row.count = 0; }
  row.count++;
  rate.set(ip, row);
  return row.count > 5;
}
app.post("/api/v1/applications", async (req, res) => {
  if (limited(req.ip)) return res.status(429).json({ error: "rate_limited" });
  const body = req.body || {};
  if (body.website) return res.status(400).json({ error: "invalid_submission" });
  const type = typeof body.type === "string" ? body.type.trim().toLowerCase() : "";
  if (!new Set(["player", "team", "staff", "manager"]).has(type)) return res.status(400).json({ error: "invalid_type" });
  const answers = body.answers && typeof body.answers === "object" && !Array.isArray(body.answers) ? body.answers : {};
  const submission = {
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    type,
    discordId: String(body.discordId || "").slice(0, 32),
    robloxId: String(body.robloxId || "").slice(0, 32),
    name: String(body.name || "").slice(0, 100),
    answers: Object.fromEntries(Object.entries(answers).slice(0, 20).map(([key, value]) => [String(key).slice(0, 50), String(value).slice(0, 2000)]))
  };
  try {
    if (neonPool) {
      await neonPool.query("INSERT INTO ngf_platform_applications (id, created_at, payload) VALUES ($1, $2, $3::jsonb)", [submission.id, submission.createdAt, JSON.stringify(submission)]);
    } else {
      const current = readJson(applicationsPath, []);
      current.push(submission);
      writeJson(applicationsPath, current.slice(-5000));
    }
    await appendAudit({ event: "application.submitted", id: submission.id, type, discordId: submission.discordId || null });
  } catch (error) {
    console.error("Application persistence failed:", error);
    return res.status(503).json({ error: "storage_unavailable" });
  }
  if (process.env.SL_APPLICATION_WEBHOOK_URL) {
    await fetch(process.env.SL_APPLICATION_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "New " + type + " application: " + (submission.name || "Unnamed") + (submission.discordId ? " (<@" + submission.discordId + ">)" : ""),
        allowed_mentions: { parse: [] },
        embeds: [{
          title: type[0].toUpperCase() + type.slice(1) + " application",
          description: Object.entries(submission.answers).map(([key, value]) => "**" + key + "**\n" + value).join("\n\n").slice(0, 5500),
          footer: { text: submission.id }
        }]
      })
    }).catch(error => console.error("Application webhook failed:", error));
  }
  res.status(201).json({ ok: true, id: submission.id });
});

app.get("/api/v1/admin/summary", auth, async (_req, res) => {
  try {
    const db = await loadDb();
    let applications, audit, matches;
    if (neonPool) {
      const counts = await neonPool.query(
        "SELECT (SELECT COUNT(*) FROM ngf_platform_applications)::int AS applications, " +
        "(SELECT COUNT(*) FROM ngf_platform_audit)::int AS audit, " +
        "(SELECT jsonb_array_length(payload) FROM ngf_platform_data WHERE key = 'matches') AS matches"
      );
      applications = counts.rows[0].applications;
      audit = counts.rows[0].audit;
      matches = counts.rows[0].matches || 0;
    } else {
      applications = Object.keys(db.settings?.applications || {}).length + readJson(applicationsPath, []).length;
      audit = readJsonLinesFallback(auditPath, 100).length;
      matches = externalData("matches").length;
    }
    res.json({ teams: Object.keys(db.teams || {}).length, applications, auditEvents: audit, matches });
  } catch (error) {
    console.error("Admin summary failed:", error);
    res.status(503).json({ error: "data_unavailable" });
  }
});
app.get("/api/v1/admin/logs", auth, async (_req, res) => {
  try { res.json({ data: await getAudit(250) }); }
  catch { res.status(503).json({ error: "data_unavailable" }); }
});
app.post("/api/v1/audit", async (req, res) => {
  const secret = process.env.SL_AUDIT_INGEST_SECRET;
  if (!secret || !safeEqual(String(req.headers["x-sl-audit-secret"] || ""), secret)) return res.status(401).json({ error: "unauthorized" });
  const event = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  try {
    await appendAudit({
      event: String(event.event || "security.event").slice(0, 100),
      guildId: String(event.guildId || "").slice(0, 32) || null,
      executorId: String(event.executorId || "").slice(0, 32) || null,
      details: event.details && typeof event.details === "object" ? event.details : {}
    });
    res.status(204).end();
  } catch { res.status(503).json({ error: "storage_unavailable" }); }
});

async function probe(url) {
  if (!url) return { configured: false, ok: false, latencyMs: null };
  const started = Date.now();
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: "manual" });
    return { configured: true, ok: response.ok || (response.status >= 300 && response.status < 400), status: response.status, latencyMs: Date.now() - started };
  } catch { return { configured: true, ok: false, status: null, latencyMs: Date.now() - started }; }
}
async function statusSnapshot() {
  const services = {
    website: process.env.SL_WEBSITE_URL || "https://superleague.site",
    verification: process.env.SL_VERIFY_HEALTH_URL || "https://verify.superleague.site/health",
    minecraft: process.env.SL_MC_HEALTH_URL || "",
    api: process.env.SL_API_HEALTH_URL || "",
    discord: process.env.SL_DISCORD_HEALTH_URL || ""
  };
  const result = {};
  for (const [key, value] of Object.entries(services)) result[key] = value ? await probe(value) : { configured: false, ok: false, latencyMs: null };
  if (process.env.DISCORD_BOT_TOKEN) {
    try {
      await discordRequest("/users/@me");
      result.discord = { configured: true, ok: true, latencyMs: result.discord.latencyMs ?? null };
    } catch { result.discord = { configured: true, ok: false, latencyMs: null }; }
  }
  return { generatedAt: new Date().toISOString(), services: result };
}
app.get("/status.json", async (_req, res) => res.json(await statusSnapshot()));

const redirects = (() => {
  try { return JSON.parse(process.env.SL_REDIRECTS_JSON || "{}"); } catch { return {}; }
})();
app.get("/go/:key", (req, res) => {
  const target = redirects[req.params.key];
  if (typeof target !== "string" || !/^https:\/\//i.test(target)) return res.status(404).sendFile(path.join(ROOT, "404.html"));
  res.redirect(302, target);
});
app.get("/admin", auth, (_req, res) => sendPage("admin.html", res));
app.get("/logs", auth, (_req, res) => sendPage("logs.html", res));

app.get("/", (req, res) => {
  const subdomain = String(req.hostname || "").toLowerCase().split(".")[0];
  const pages = { api: "api.html", status: "status.html", docs: "docs.html", apply: "apply.html", cdn: "landing.html", go: "landing.html" };
  if (subdomain === "admin") return auth(req, res, () => sendPage("admin.html", res));
  if (subdomain === "logs") return auth(req, res, () => sendPage("logs.html", res));
  return sendPage(pages[subdomain] || "landing.html", res);
});

app.use(express.static(ROOT, { extensions: ["html"] }));
app.use((_req, res) => res.status(404).sendFile(path.join(ROOT, "404.html")));
app.use((error, _req, res, _next) => {
  console.error(error);
  res.status(500).json({ error: "internal_error" });
});

async function shutdown(signal) {
  console.log(signal + " received; shutting down platform.");
  try { if (neonPool) await neonPool.end(); } catch (error) { console.error("PostgreSQL shutdown error:", error); }
  process.exit(0);
}
process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));

initializeDatabase()
  .then(() => {
    if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) throw new Error("PORT must be a valid TCP port.");
    app.listen(PORT, "0.0.0.0", () => console.log("NextGen Football platform listening on " + PORT));
  })
  .catch(error => {
    console.error("Platform startup failed:", error);
    process.exit(1);
  });
