const fs = require("fs");
const path = require("path");
const { loadEnv } = require("./config");

loadEnv();

function getToken() {
  return process.env.TELEGRAM_BOT_TOKEN || "";
}

function getChatIds() {
  return String(process.env.TELEGRAM_CHAT_ID || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function hasTelegramConfig() {
  return Boolean(getToken());
}

function apiUrl(method, token = getToken()) {
  const base = (process.env.TELEGRAM_API_BASE || "https://api.telegram.org").replace(/\/+$/, "");
  return `${base}/bot${token}/${method}`;
}

async function telegramFetch(method, options = {}, token = getToken()) {
  if (!token) return { ok: false, error: "telegram token kosong" };
  try {
    const res = await fetch(apiUrl(method, token), {
      ...options,
      signal: options.signal || AbortSignal.timeout(45000),
    });
    let data = null;
    try {
      data = await res.json();
    } catch (_) {}
    if (!res.ok || (data && data.ok === false)) {
      return {
        ok: false,
        status: res.status,
        error: (data && data.description) || `HTTP ${res.status}`,
      };
    }
    return { ok: true, data };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function sendMessage(chatId, text, options = {}) {
  if (!getToken() || !chatId) return { ok: false, error: "telegram belum dikonfigurasi" };
  return telegramFetch("sendMessage", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: String(text).slice(0, 4000),
      parse_mode: options.parseMode || undefined,
      disable_web_page_preview: true,
    }),
  });
}

async function sendPhoto(chatId, photo, caption = "", options = {}) {
  if (!getToken() || !chatId) return { ok: false, error: "telegram belum dikonfigurasi" };
  try {
    const form = new FormData();
    form.append("chat_id", String(chatId));
    if (caption) form.append("caption", String(caption).slice(0, 1000));
    const buf = Buffer.isBuffer(photo) ? photo : Buffer.from(photo);
    form.append("photo", new Blob([buf], { type: "image/png" }), options.filename || "bardi-qr.png");
    return telegramFetch("sendPhoto", { method: "POST", body: form });
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function sendDocument(chatId, documentPath, caption = "", options = {}) {
  const token = options.token || getToken();
  if (!token || !chatId) return { ok: false, error: "telegram belum dikonfigurasi" };
  try {
    const buf = fs.readFileSync(documentPath);
    const form = new FormData();
    form.append("chat_id", String(chatId));
    if (caption) form.append("caption", String(caption).slice(0, 1024));
    const filename = options.filename || path.basename(documentPath);
    form.append(
      "document",
      new Blob([buf], { type: options.mimeType || "video/mp4" }),
      filename
    );
    return telegramFetch(
      "sendDocument",
      {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(options.timeoutMs || 120000),
      },
      token
    );
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function getUpdates(offset = 0, timeoutSec = 30) {
  if (!getToken()) return { ok: false, error: "TELEGRAM_BOT_TOKEN kosong" };
  const params = new URLSearchParams({
    timeout: String(timeoutSec),
    offset: String(offset),
    allowed_updates: JSON.stringify(["message"]),
  });
  const res = await telegramFetch(`getUpdates?${params.toString()}`, {
    method: "GET",
    signal: AbortSignal.timeout((timeoutSec + 10) * 1000),
  });
  if (!res.ok) return res;
  const list = res.data && Array.isArray(res.data.result) ? res.data.result : [];
  return { ok: true, data: list };
}

function primaryChatId() {
  return getChatIds()[0] || "";
}

module.exports = {
  loadEnv,
  getToken,
  getChatIds,
  hasTelegramConfig,
  primaryChatId,
  sendMessage,
  sendPhoto,
  sendDocument,
  getUpdates,
};
