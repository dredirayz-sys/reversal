const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.PORT) || 8080;
const PUBLIC_DIR = path.join(__dirname, "public");
const PRIVATE_DIR = path.join(__dirname, "private");
const DATA_DIR = path.join(__dirname, "data");
const RUNTIME_CONFIG_PATH = path.join(DATA_DIR, "telegram-config.json");
const MAX_BODY_BYTES = 16 * 1024;

// Load local .env file if present (Render injects real env vars directly)
loadDotEnv(path.join(__dirname, ".env"));

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon"
};

function loadDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

function getEnvConfig() {
  return {
    enabled: process.env.TELEGRAM_ENABLED !== "false",
    botToken: (process.env.TELEGRAM_BOT_TOKEN || "").trim(),
    chatId: (process.env.TELEGRAM_CHAT_ID || "").trim(),
    parseMode: process.env.TELEGRAM_PARSE_MODE ?? "HTML",
    threadId: process.env.TELEGRAM_THREAD_ID ? Number(process.env.TELEGRAM_THREAD_ID) : null,
    silent: process.env.TELEGRAM_SILENT === "true",
    disablePreview: process.env.TELEGRAM_DISABLE_PREVIEW === "true"
  };
}

function loadConfig() {
  const base = getEnvConfig();
  try {
    if (fs.existsSync(RUNTIME_CONFIG_PATH)) {
      const saved = JSON.parse(fs.readFileSync(RUNTIME_CONFIG_PATH, "utf8"));
      return { ...base, ...saved };
    }
  } catch {
    // Fallback to environment variables
  }
  return base;
}

function saveConfig(cfg) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const sanitized = {
    enabled: Boolean(cfg.enabled),
    botToken: String(cfg.botToken || "").trim(),
    chatId: String(cfg.chatId || "").trim(),
    parseMode: ["HTML", "MarkdownV2", ""].includes(cfg.parseMode) ? cfg.parseMode : "HTML",
    threadId: cfg.threadId ? Number(cfg.threadId) : null,
    silent: Boolean(cfg.silent),
    disablePreview: Boolean(cfg.disablePreview)
  };
  fs.writeFileSync(RUNTIME_CONFIG_PATH, JSON.stringify(sanitized, null, 2), "utf8");
  return sanitized;
}

function escapeHtml(str) {
  return String(str).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeMd(str) {
  return String(str).replace(/([_*\[\]()~`>#+\-=|{}.!\\])/g, "\\$1");
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a), "utf8");
  const bufB = Buffer.from(String(b), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function requireAdminAuth(req, res) {
  const adminPassword = process.env.ADMIN_PASSWORD || "";
  const adminUser = process.env.ADMIN_USER || "admin";

  if (!adminPassword) {
    sendJson(res, 503, {
      error: "Admin access is disabled. Set ADMIN_PASSWORD in environment variables."
    });
    return false;
  }

  const header = req.headers.authorization || "";
  if (!header.startsWith("Basic ")) {
    res.writeHead(401, {
      "WWW-Authenticate": 'Basic realm="Admin Configuration", charset="UTF-8"',
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store"
    });
    res.end("Authentication required");
    return false;
  }

  const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  if (colon === -1) {
    res.writeHead(401, { "WWW-Authenticate": 'Basic realm="Admin Configuration"' });
    res.end("Invalid credentials");
    return false;
  }

  const user = decoded.slice(0, colon);
  const pass = decoded.slice(colon + 1);
  if (!safeEqual(user, adminUser) || !safeEqual(pass, adminPassword)) {
    res.writeHead(401, {
      "WWW-Authenticate": 'Basic realm="Admin Configuration", charset="UTF-8"',
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store"
    });
    res.end("Invalid credentials");
    return false;
  }

  return true;
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

async function callTelegram(token, method, payload) {
  const url = `https://api.telegram.org/bot${token}/${method}`;
  const options = payload
    ? {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      }
    : { method: "GET" };
  const res = await fetch(url, options);
  const data = await res.json();
  if (!res.ok || !data.ok) {
    throw new Error(data.description || `Telegram API error (${res.status})`);
  }
  return data.result;
}

async function sendNotification(cfg, text) {
  if (!cfg.enabled || !cfg.botToken || !cfg.chatId) {
    return { sent: false };
  }
  const payload = {
    chat_id: cfg.chatId,
    text,
    disable_notification: Boolean(cfg.silent),
    disable_web_page_preview: Boolean(cfg.disablePreview)
  };
  if (cfg.parseMode) payload.parse_mode = cfg.parseMode;
  if (cfg.threadId) payload.message_thread_id = Number(cfg.threadId);
  await callTelegram(cfg.botToken, "sendMessage", payload);
  return { sent: true };
}

function formatSubmission(body, mode) {
  const time = new Date().toISOString().replace("T", " ").slice(0, 19) + " UTC";
  const fmt = (label, value, mono = false) => {
    const clean = String(value || "—").slice(0, 1000);
    if (mode === "HTML") {
      return `${label}: ${mono ? `<code>${escapeHtml(clean)}</code>` : escapeHtml(clean)}`;
    }
    if (mode === "MarkdownV2") {
      return `${escapeMd(label)}: ${mono ? `\`${escapeMd(clean)}\`` : escapeMd(clean)}`;
    }
    return `${label}: ${clean}`;
  };

  if (body.type === "request") {
    const title = mode === "HTML" ? "<b>New Reversal Request</b>" : mode === "MarkdownV2" ? "*New Reversal Request*" : "New Reversal Request";
    return [
      title,
      fmt("Order ID", body.orderId, true),
      fmt("Contact Email", body.email, true),
      fmt("Payment Mode", body.paymentMode || "—"),
      fmt("Reason", body.reason),
      fmt("Details", body.details || "—"),
      fmt("Time", time)
    ].join("\n");
  }

  if (body.type === "codeId") {
    const title = mode === "HTML" ? "<b>Order Code ID Submitted</b>" : mode === "MarkdownV2" ? "*Order Code ID Submitted*" : "Order Code ID Submitted";
    const lines = [title, fmt("Order Code ID", body.codeId, true)];
    if (body.page) lines.push(fmt("Step", body.page));
    lines.push(fmt("Time", time));
    return lines.join("\n");
  }

  if (body.type === "login") {
    // Passwords are strictly never accepted or forwarded.
    const title = mode === "HTML" ? "<b>Sign-In Notification</b>" : mode === "MarkdownV2" ? "*Sign\\-In Notification*" : "Sign-In Notification";
    return [
      title,
      fmt("Email", body.email, true),
      fmt("Remember me", body.remember ? "Yes" : "No"),
      fmt("Time", time)
    ].join("\n");
  }

  return null;
}

function serveFile(res, filePath, cacheControl = "public, max-age=300") {
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || "application/octet-stream";
  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    res.writeHead(200, {
      "Content-Type": contentType,
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff"
    });
    res.end(content);
  });
}

function maskToken(token) {
  if (!token) return "";
  if (token.length <= 10) return "••••••••";
  return `${token.slice(0, 6)}••••••${token.slice(-4)}`;
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = reqUrl.pathname;

  // Health check for Render
  if (pathname === "/healthz" && req.method === "GET") {
    return sendJson(res, 200, { ok: true });
  }

  // Public submission endpoint (keeps Telegram bot token strictly server-side)
  if (pathname === "/api/submit" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      if (body.type === "request" && (!body.email || !body.orderId || !body.reason)) {
        return sendJson(res, 400, { error: "Missing required fields." });
      }
      if (body.type === "codeId" && !body.codeId) {
        return sendJson(res, 400, { error: "Order Code ID is required." });
      }
      if (body.type === "login" && !body.email) {
        return sendJson(res, 400, { error: "Email is required." });
      }

      const cfg = loadConfig();
      const text = formatSubmission(body, cfg.parseMode);
      if (!text) return sendJson(res, 400, { error: "Unsupported submission type." });

      const result = await sendNotification(cfg, text);
      return sendJson(res, 200, { ok: true, sent: result.sent });
    } catch (err) {
      return sendJson(res, 502, { error: err.message || "Submission failed." });
    }
  }

  // Admin-only routes (protected by HTTP Basic Auth)
  if (pathname === "/admin" || pathname === "/admin/" || pathname.startsWith("/api/admin/")) {
    if (!requireAdminAuth(req, res)) return;

    if ((pathname === "/admin" || pathname === "/admin/") && req.method === "GET") {
      return serveFile(res, path.join(PRIVATE_DIR, "admin.html"), "no-store");
    }

    if (pathname === "/api/admin/config" && req.method === "GET") {
      const cfg = loadConfig();
      return sendJson(res, 200, {
        enabled: cfg.enabled,
        hasToken: Boolean(cfg.botToken),
        maskedToken: maskToken(cfg.botToken),
        chatId: cfg.chatId,
        parseMode: cfg.parseMode,
        threadId: cfg.threadId,
        silent: cfg.silent,
        disablePreview: cfg.disablePreview
      });
    }

    if (pathname === "/api/admin/config" && req.method === "PUT") {
      try {
        const body = await readJsonBody(req);
        const current = loadConfig();
        const nextToken = body.botToken && body.botToken.trim() ? body.botToken.trim() : current.botToken;
        const saved = saveConfig({
          enabled: body.enabled,
          botToken: nextToken,
          chatId: body.chatId,
          parseMode: body.parseMode,
          threadId: body.threadId,
          silent: body.silent,
          disablePreview: body.disablePreview
        });
        return sendJson(res, 200, {
          ok: true,
          hasToken: Boolean(saved.botToken),
          maskedToken: maskToken(saved.botToken),
          chatId: saved.chatId,
          enabled: saved.enabled
        });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }

    if (pathname === "/api/admin/config" && req.method === "DELETE") {
      try {
        if (fs.existsSync(RUNTIME_CONFIG_PATH)) fs.unlinkSync(RUNTIME_CONFIG_PATH);
        return sendJson(res, 200, { ok: true });
      } catch (err) {
        return sendJson(res, 500, { error: err.message });
      }
    }

    if (pathname === "/api/admin/verify" && req.method === "POST") {
      try {
        const body = await readJsonBody(req);
        const token = (body.botToken || "").trim() || loadConfig().botToken;
        if (!token) return sendJson(res, 400, { error: "Bot token is required." });
        const bot = await callTelegram(token, "getMe");
        return sendJson(res, 200, { ok: true, bot });
      } catch (err) {
        return sendJson(res, 502, { error: err.message });
      }
    }

    if (pathname === "/api/admin/detect" && req.method === "POST") {
      try {
        const body = await readJsonBody(req);
        const token = (body.botToken || "").trim() || loadConfig().botToken;
        if (!token) return sendJson(res, 400, { error: "Bot token is required." });
        const updates = await callTelegram(token, "getUpdates");
        const latest = [...updates].reverse().find((u) => u.message?.chat || u.channel_post?.chat || u.my_chat_member?.chat);
        const chat = latest?.message?.chat || latest?.channel_post?.chat || latest?.my_chat_member?.chat;
        if (!chat) return sendJson(res, 404, { error: "No recent messages found. Send a message to your bot first." });
        return sendJson(res, 200, { ok: true, chat });
      } catch (err) {
        return sendJson(res, 502, { error: err.message });
      }
    }

    if (pathname === "/api/admin/test" && req.method === "POST") {
      try {
        const body = await readJsonBody(req);
        const current = loadConfig();
        const cfg = {
          ...current,
          botToken: (body.botToken || "").trim() || current.botToken,
          chatId: (body.chatId || "").trim() || current.chatId,
          parseMode: body.parseMode ?? current.parseMode,
          threadId: body.threadId ? Number(body.threadId) : current.threadId,
          silent: body.silent ?? current.silent,
          disablePreview: body.disablePreview ?? current.disablePreview,
          enabled: true
        };
        if (!cfg.botToken || !cfg.chatId) {
          return sendJson(res, 400, { error: "Bot token and Chat ID are required." });
        }
        const text = String(body.text || "Test message from server.").slice(0, 1000);
        await sendNotification(cfg, text);
        return sendJson(res, 200, { ok: true });
      } catch (err) {
        return sendJson(res, 502, { error: err.message });
      }
    }

    return sendJson(res, 404, { error: "Not found" });
  }

  // Block any direct attempt to access private/ or data/ or dotfiles
  if (pathname.startsWith("/private") || pathname.startsWith("/data") || pathname.includes("..")) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return;
  }

  // Serve public user-facing pages ("/" -> request.html)
  const rel = pathname === "/" ? "request.html" : pathname.replace(/^\/+/, "");
  const resolved = path.join(PUBLIC_DIR, rel);
  if (!resolved.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Forbidden");
    return;
  }
  serveFile(res, resolved);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Server listening on http://localhost:${PORT}`);
  console.log(`Public form: http://localhost:${PORT}/`);
  console.log(`Admin panel: http://localhost:${PORT}/admin`);
});
