const fs = require("fs");
const path = require("path");
const { fork } = require("child_process");
const { loadEnv, envBool, parseCameraIndexes } = require("./config");
const telegram = require("./telegram");

loadEnv();

const RECORDER = path.join(__dirname, "recorder.js");
const BASE_PROFILE = path.join(__dirname, ".chrome-profile");
const CAM_INDEXES = parseCameraIndexes();
const AUTO_START = envBool("AUTO_START", true);
const RESTART_DELAY_MS = 5000;
let shuttingDown = false;
let reqSeq = 0;

const cameras = CAM_INDEXES.map((idx) => ({
  idx,
  camId: `cam${idx}`,
  profileDir: resolveProfileDir(idx),
  child: null,
  desired: false,
  restartTimer: null,
  status: null,
  startedAt: 0,
}));

function log(msg) {
  console.log(`[sup] ${msg}`);
}

function resolveProfileDir(idx) {
  const explicit =
    process.env[`BARDI_CAM${idx}_PROFILE`] ||
    process.env[`BARDI_PROFILE_CAM${idx}`];
  if (explicit) return path.resolve(explicit);
  if (CAM_INDEXES.length === 1) {
    if (process.env.BARDI_PROFILE_DIR) return path.resolve(process.env.BARDI_PROFILE_DIR);
    return BASE_PROFILE;
  }
  return path.join(__dirname, ".profiles", `cam${idx}`);
}

function ensureProfileDir(cam) {
  const dir = cam.profileDir;
  const hasProfile = fs.existsSync(path.join(dir, "Default")) || fs.existsSync(path.join(dir, "Local State"));
  if (hasProfile) return;
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  if (!fs.existsSync(BASE_PROFILE)) {
    fs.mkdirSync(dir, { recursive: true });
    return;
  }
  log(`bootstrap profile ${cam.camId}: copy .chrome-profile -> ${path.relative(__dirname, dir)}`);
  fs.cpSync(BASE_PROFILE, dir, { recursive: true, force: true });
  for (const name of fs.readdirSync(dir)) {
    if (/^(Singleton|\.com\.google\.Chrome)/i.test(name)) {
      try { fs.rmSync(path.join(dir, name), { recursive: true, force: true }); } catch (_) {}
    }
  }
}

function setStatus(cam, patch) {
  cam.status = { ...(cam.status || {}), ...patch, updatedAt: Date.now() };
}

function startCamera(cam, reason = "auto") {
  if (shuttingDown) return false;
  cam.desired = true;
  if (cam.child && !cam.child.killed) return false;
  if (cam.restartTimer) {
    clearTimeout(cam.restartTimer);
    cam.restartTimer = null;
  }
  try {
    ensureProfileDir(cam);
  } catch (e) {
    log(`gagal siapkan profile ${cam.camId}: ${e.message}`);
    scheduleRestart(cam);
    return false;
  }
  const env = {
    ...process.env,
    BARDI_CAM_INDEX: String(cam.idx),
    BARDI_CAM_ID_OFFSET: String(cam.idx),
    BARDI_PROFILE_DIR: cam.profileDir,
    BARDI_ENABLE_TELEGRAM_QR: "1",
  };
  const child = fork(RECORDER, ["--headless"], {
    cwd: __dirname,
    env,
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  cam.child = child;
  cam.startedAt = Date.now();
  setStatus(cam, { state: "starting", authRequired: false });
  log(`start ${cam.camId} pid=${child.pid} (${reason}) profile=${path.relative(__dirname, cam.profileDir) || "."}`);

  child.on("message", (msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "state") setStatus(cam, msg.data || {});
    if (msg.type === "auth_required") setStatus(cam, { authRequired: true });
    if (msg.type === "auth_ok") setStatus(cam, { authRequired: false });
  });

  child.on("error", (err) => {
    log(`child ${cam.camId} error: ${err.message}`);
  });

  child.on("exit", (code, signal) => {
    if (cam.child === child) {
      cam.child = null;
      cam.status = { ...(cam.status || {}), state: "stopped", exitCode: code, signal };
    }
    log(`exit ${cam.camId} code=${code} signal=${signal || "-"}`);
    if (cam.desired && !shuttingDown) {
      scheduleRestart(cam);
    }
  });
  return true;
}

function scheduleRestart(cam) {
  if (shuttingDown || !cam.desired || cam.restartTimer) return;
  log(`restart ${cam.camId} dalam ${RESTART_DELAY_MS / 1000}s`);
  cam.restartTimer = setTimeout(() => {
    cam.restartTimer = null;
    if (!shuttingDown && cam.desired && !cam.child) startCamera(cam, "restart");
  }, RESTART_DELAY_MS);
  cam.restartTimer.unref?.();
}

function stopCamera(cam, timeoutMs = 120000) {
  cam.desired = false;
  if (cam.restartTimer) {
    clearTimeout(cam.restartTimer);
    cam.restartTimer = null;
  }
  const child = cam.child;
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    cam.child = null;
    setStatus(cam, { state: "stopped" });
    return Promise.resolve();
  }
  log(`stop ${cam.camId} pid=${child.pid} (flush + upload...)`);
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(killTimer);
      resolve();
    };
    const killTimer = setTimeout(() => {
      log(`stop ${cam.camId} timeout, SIGKILL`);
      try { child.kill("SIGKILL"); } catch (_) {}
      finish();
    }, timeoutMs);
    child.once("exit", finish);
    try { child.kill("SIGTERM"); } catch (_) { finish(); }
  });
}

function askCamera(cam, payload, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const child = cam.child;
    if (!child || !child.connected) return resolve(null);
    const reqId = ++reqSeq;
    let done = false;
    const cleanup = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.off("message", onMsg);
      resolve(result);
    };
    let result = null;
    const onMsg = (msg) => {
      if (msg && msg.type === "reply" && msg.reqId === reqId) {
        result = msg.data;
        cleanup();
      }
    };
    const timer = setTimeout(cleanup, timeoutMs);
    child.on("message", onMsg);
    try {
      child.send({ ...payload, reqId });
    } catch (_) {
      cleanup();
    }
  });
}

function resolveTargets(argText) {
  const args = String(argText || "").trim().split(/\s+/).filter(Boolean);
  if (!args.length) return { targets: cameras };
  const targets = [];
  for (const raw of args) {
    const token = raw.replace(/^@\S+/, "");
    if (token.toLowerCase() === "all" || token.toLowerCase() === "semua") {
      return { targets: cameras };
    }
    const m = token.match(/(\d+)/);
    if (!m) continue;
    const idx = parseInt(m[1], 10);
    const cam = cameras.find((c) => c.idx === idx);
    if (cam && !targets.includes(cam)) targets.push(cam);
  }
  if (!targets.length) return { error: `Kamera tidak dikenal. Pilihan: ${cameras.map((c) => c.camId).join(", ")}` };
  return { targets };
}

function formatDuration(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h ? `${h}j ${m}m ${s}d` : m ? `${m}m ${s}d` : `${s}d`;
}

async function buildStatusText() {
  const lines = ["📹 Status Bardi Recorder"];
  for (const cam of cameras) {
    const running = Boolean(cam.child && cam.child.exitCode === null);
    if (!running) {
      lines.push(`• ${cam.camId}: STOPPED${cam.desired ? " (menunggu restart)" : ""}`);
      continue;
    }
    const st = await askCamera(cam, { type: "status" }, 3000);
    const auth = st ? (st.authRequired ? "PERLU SCAN QR" : "login OK") : "?";
    const uptime = formatDuration(Date.now() - cam.startedAt);
    const recs = st && Array.isArray(st.recorders) ? st.recorders : [];
    const recParts = recs.map((r) =>
      `${r.camId}: ${r.videoPackets}v/${r.audioPackets}a pkt, ${r.frames} frame, lostV=${r.lostVideoPackets}, lostA=${r.lostAudioPackets}`
    );
    const pending = st ? st.pendingUploads : 0;
    const lastUp = st && st.lastUpload ? ` | upload: ${st.lastUpload.ok ? "OK" : "GAGAL"} ${st.lastUpload.file || ""}`.trimEnd() : "";
    lines.push(
      `• ${cam.camId}: RUNNING pid=${cam.child.pid} uptime=${uptime} | auth=${auth}${pending ? ` | uploadQueue=${pending}` : ""}${lastUp}`
    );
    if (recParts.length) lines.push(`  ${recParts.join("; ")}`);
  }
  return lines.join("\n");
}

const HELP_TEXT = [
  "📹 Bardi Recorder Bot",
  "",
  "/start [cam0|cam1|all] — mulai rekam (default semua)",
  "/stop [cam0|cam1|all] — stop rekam + flush/upload",
  "/status — status kamera, auth, packet, upload",
  "/qr [cam0|cam1] — kirim ulang QR login ke Telegram",
  "/help — bantuan",
].join("\n");

async function handleTelegramMessage(msg) {
  if (!msg || !msg.chat || typeof msg.text !== "string") return;
  const chatId = String(msg.chat.id);
  const allowed = telegram.getChatIds();
  if (!allowed.length) {
    log(`pesan dari chat_id=${chatId} tapi TELEGRAM_CHAT_ID belum diset`);
    await telegram.sendMessage(
      chatId,
      `Chat ID kamu: ${chatId}\nTambahkan TELEGRAM_CHAT_ID=${chatId} ke .env lalu restart service.`
    );
    return;
  }
  if (!allowed.includes(chatId)) {
    log(`abaikan pesan dari chat_id tidak terdaftar: ${chatId}`);
    return;
  }

  const text = msg.text.trim();
  const parts = text.split(/\s+/);
  const cmd = parts[0].toLowerCase().replace(/@.*$/, "");
  const argText = parts.slice(1).join(" ");

  if (cmd === "/help") {
    await telegram.sendMessage(chatId, HELP_TEXT);
    return;
  }

  if (cmd === "/start" || cmd === "/record") {
    const { targets, error } = resolveTargets(argText);
    if (error) return void (await telegram.sendMessage(chatId, error));
    const started = [];
    for (const cam of targets) {
      const wasRunning = Boolean(cam.child && cam.child.exitCode === null);
      if (!wasRunning) startCamera(cam, "telegram");
      started.push(`${cam.camId}${wasRunning ? " (sudah jalan)" : ""}`);
    }
    await telegram.sendMessage(chatId, `▶️ Recording dimulai: ${started.join(", ")}\nCek /status untuk monitor.`);
    return;
  }

  if (cmd === "/stop") {
    const { targets, error } = resolveTargets(argText);
    if (error) return void (await telegram.sendMessage(chatId, error));
    await telegram.sendMessage(chatId, `⏳ Menghentikan ${targets.map((c) => c.camId).join(", ")} (flush + upload)...`);
    await Promise.all(targets.map((c) => stopCamera(c)));
    await telegram.sendMessage(chatId, `⏹️ Recording dihentikan: ${targets.map((c) => c.camId).join(", ")}`);
    return;
  }

  if (cmd === "/status" || cmd === "/stat") {
    const st = await buildStatusText();
    await telegram.sendMessage(chatId, st);
    return;
  }

  if (cmd === "/qr" || cmd === "/login") {
    const { targets, error } = resolveTargets(argText);
    if (error) return void (await telegram.sendMessage(chatId, error));
    const running = targets.filter((c) => c.child && c.child.exitCode === null);
    if (!running.length) {
      await telegram.sendMessage(chatId, "Recorder belum jalan. Jalankan /start dulu.");
      return;
    }
    for (const cam of running) {
      await askCamera(cam, { type: "send_qr", chatId }, 5000);
    }
    await telegram.sendMessage(chatId, `📷 Permintaan cek QR dikirim ke ${running.map((c) => c.camId).join(", ")}.`);
    return;
  }

  await telegram.sendMessage(chatId, `Perintah tidak dikenal: ${cmd}\n\n${HELP_TEXT}`);
}

let pollOffset = 0;
async function initTelegramOffset() {
  try {
    const res = await telegram.getUpdates(0, 0);
    if (res.ok && Array.isArray(res.data)) {
      for (const u of res.data) {
        if (typeof u.update_id === "number") pollOffset = Math.max(pollOffset, u.update_id + 1);
      }
      if (res.data.length) log(`lewati ${res.data.length} update lama, offset=${pollOffset}`);
    }
  } catch (_) {}
}

async function startBot() {
  if (!telegram.hasTelegramConfig()) {
    log("Telegram bot nonaktif: TELEGRAM_BOT_TOKEN belum diset di .env");
    return;
  }
  if (!telegram.getChatIds().length) {
    log("Telegram token ada tapi TELEGRAM_CHAT_ID kosong; kirim pesan ke bot untuk melihat chat_id");
  }
  await initTelegramOffset();
  log("Telegram bot polling aktif");
  while (!shuttingDown) {
    try {
      const res = await telegram.getUpdates(pollOffset, 30);
      if (res.ok && Array.isArray(res.data)) {
        for (const update of res.data) {
          pollOffset = Math.max(pollOffset, update.update_id + 1);
          if (update.message) {
            handleTelegramMessage(update.message).catch((e) => log(`handler error: ${e.message}`));
          }
        }
      } else if (!res.ok) {
        if (!/timeout|aborted/i.test(res.error || "")) log(`getUpdates error: ${res.error}`);
        await new Promise((r) => setTimeout(r, 3000));
      }
    } catch (e) {
      log(`polling error: ${e.message}`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`menerima ${signal}, menghentikan semua recorder...`);
  await Promise.all(cameras.map((c) => stopCamera(c, 150000)));
  log("selesai");
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

(async () => {
  log(`kamera: ${cameras.map((c) => c.camId).join(", ")} | autoStart=${AUTO_START}`);
  if (AUTO_START) {
    for (const cam of cameras) startCamera(cam, "boot");
  } else {
    log("AUTO_START=false; menunggu perintah /start dari Telegram");
  }
  startBot().catch((e) => log(`bot fatal: ${e.message}`));
})();
