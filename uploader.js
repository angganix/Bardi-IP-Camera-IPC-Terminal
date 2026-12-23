const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { loadEnv } = require("./config");

loadEnv();

const OUT_DIR = path.join(__dirname, "recordings");

function camIndexFromId(camId) {
  const m = String(camId || "").match(/(\d+)/);
  if (m) return parseInt(m[1], 10);
  const envIdx = parseInt(process.env.BARDI_CAM_INDEX || "", 10);
  return Number.isInteger(envIdx) ? envIdx : 0;
}

/**
 * One IP camera -> one rclone remote target.
 * Supported env names (first match wins):
 *   RCLONE_REMOTE_CAM0=mega-cam0:bardi/cam0
 *   BARDI_CAM0_RCLONE_REMOTE=...
 *   RCLONE_REMOTE=... (single camera deployment)
 */
function getRemoteForCam(camId) {
  const idx = camIndexFromId(camId);
  const candidates = [
    process.env[`RCLONE_REMOTE_CAM${idx}`],
    process.env[`BARDI_CAM${idx}_RCLONE_REMOTE`],
    process.env[`RCLONE_REMOTE_CAM_${idx}`],
    process.env.RCLONE_REMOTE,
  ];
  for (const c of candidates) {
    if (c && String(c).trim()) return String(c).trim();
  }
  return "";
}

function joinRemote(remote, relPath) {
  const base = String(remote).replace(/\/+$/, "");
  const rel = String(relPath || "").replace(/^\/+/, "");
  if (!base) return rel;
  if (!rel) return base;
  return base.endsWith(":") ? `${base}${rel}` : `${base}/${rel}`;
}

function metaPathFor(localPath) {
  return path.join(path.dirname(localPath), `.${path.basename(localPath)}.json`);
}

function remoteRelPath(localPath) {
  const abs = path.resolve(localPath);
  const rel = path.relative(OUT_DIR, abs);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    return rel.split(path.sep).join("/");
  }
  return path.basename(abs);
}

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function removeEmptyDirs(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const full = path.join(dir, entry.name);
    removeEmptyDirs(full);
    try {
      if (fs.readdirSync(full).length === 0) fs.rmdirSync(full);
    } catch (_) {}
  }
}

function readCamId(localPath) {
  try {
    const raw = fs.readFileSync(metaPathFor(localPath), "utf8");
    const meta = JSON.parse(raw);
    if (meta && meta.camId) return String(meta.camId);
  } catch (_) {}
  const m = path.basename(localPath).match(/bardi_cam(\d+)_/);
  if (m) return `cam${m[1]}`;
  return `cam${camIndexFromId("")}`;
}

function removeMeta(localPath) {
  try { fs.unlinkSync(metaPathFor(localPath)); } catch (_) {}
}

const UPLOAD_LOCK_STALE_MS = 15 * 60 * 1000;

function lockPathFor(localPath) {
  return `${metaPathFor(localPath)}.lock`;
}

function acquireUploadLock(localPath) {
  const lockPath = lockPathFor(localPath);
  try {
    const fd = fs.openSync(lockPath, "wx");
    fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    fs.closeSync(fd);
    return true;
  } catch (e) {
    if (e.code !== "EEXIST") return true;
    try {
      const st = fs.statSync(lockPath);
      if (Date.now() - st.mtimeMs > UPLOAD_LOCK_STALE_MS) {
        fs.unlinkSync(lockPath);
        return acquireUploadLock(localPath);
      }
    } catch (_) {}
    return false;
  }
}

function releaseUploadLock(localPath) {
  try { fs.unlinkSync(lockPathFor(localPath)); } catch (_) {}
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function runRclone(args, { timeoutMs = 10 * 60 * 1000 } = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const child = spawn("rclone", args, { stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => {
      if (settled) return;
      stderr += "\n[timeout] rclone melebihi batas waktu";
      try { child.kill("SIGKILL"); } catch (_) {}
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => {
      if (stderr.length < 20000) stderr += d.toString();
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, code: -1, stdout, stderr: `${stderr}${err.message}` });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: code === 0, code, stdout, stderr });
    });
  });
}

async function uploadRecording(localPath, camId, log = console.log) {
  const remoteBase = getRemoteForCam(camId);
  if (!remoteBase) {
    log(`[upload:${camId}] remote rclone belum diset untuk kamera ini; file tetap lokal: ${path.basename(localPath)}`);
    return { ok: false, skipped: true, error: "remote belum diset" };
  }
  if (!fs.existsSync(localPath)) {
    log(`[upload:${camId}] file tidak ditemukan: ${localPath}`);
    return { ok: false, error: "file tidak ditemukan" };
  }
  // Cegah dua proses (recorder + cron uploader.js) mengupload file yang sama.
  const lockDeadline = Date.now() + Math.max(0, parseInt(process.env.UPLOAD_LOCK_WAIT_SEC || "30", 10) || 30) * 1000;
  while (!acquireUploadLock(localPath)) {
    if (!fs.existsSync(localPath)) {
      log(`[upload:${camId}] ${path.basename(localPath)} sudah diproses proses lain`);
      removeMeta(localPath);
      return { ok: true, alreadyUploaded: true };
    }
    if (Date.now() > lockDeadline) {
      log(`[upload:${camId}] ${path.basename(localPath)} sedang diupload proses lain; dilewati`);
      return { ok: false, skipped: true, error: "sedang diupload proses lain" };
    }
    await sleep(500);
  }
  try {
    if (!fs.existsSync(localPath)) {
      log(`[upload:${camId}] ${path.basename(localPath)} sudah diproses proses lain`);
      removeMeta(localPath);
      return { ok: true, alreadyUploaded: true };
    }
    const relPath = remoteRelPath(localPath);
    const remoteDest = joinRemote(remoteBase, relPath);
    const retries = Math.max(1, parseInt(process.env.RCLONE_UPLOAD_RETRIES || "3", 10) || 3);
    let lastErr = "";
    for (let attempt = 1; attempt <= retries; attempt++) {
      if (!fs.existsSync(localPath)) {
        log(`[upload:${camId}] ${path.basename(localPath)} sudah diproses proses lain`);
        removeMeta(localPath);
        return { ok: true, alreadyUploaded: true };
      }
      log(`[upload:${camId}] -> ${remoteDest} (attempt ${attempt}/${retries})`);
      const res = await runRclone([
        "moveto",
        localPath,
        remoteDest,
        "--retries", "2",
        "--low-level-retries", "5",
        "--contimeout", "30s",
        "--timeout", "5m",
        "--stats-one-line",
        "--stats", "30s",
      ]);
      if (res.ok) {
        // rclone moveto should already remove the local source. Verify.
        if (fs.existsSync(localPath)) {
          try { fs.unlinkSync(localPath); } catch (_) {}
        }
        removeMeta(localPath);
        log(`[upload:${camId}] OK (move): ${relPath} -> ${remoteDest}`);
        return { ok: true, remoteDest };
      }
      if (!fs.existsSync(localPath)) {
        // File dihapus proses lain saat upload -> anggap sudah terupload.
        log(`[upload:${camId}] ${path.basename(localPath)} sudah diproses proses lain`);
        removeMeta(localPath);
        return { ok: true, alreadyUploaded: true };
      }
      lastErr = (res.stderr || res.stdout || `rc=${res.code}`).trim().slice(0, 500);
      log(`[upload:${camId}] gagal attempt ${attempt}: ${lastErr}`);
      if (attempt < retries) {
        await sleep(5000 * attempt);
      }
    }
    log(`[upload:${camId}] GAGAL upload ${relPath}; file tetap di lokal untuk retry berikutnya`);
    return { ok: false, error: lastErr };
  } finally {
    releaseUploadLock(localPath);
  }
}

async function uploadPendingLocal(log = console.log) {
  if (!fs.existsSync(OUT_DIR)) return { uploaded: 0, failed: 0, skipped: 0 };
  const files = walkFiles(OUT_DIR)
    .filter((f) => f.toLowerCase().endsWith(".mp4"))
    .sort();
  const summary = { uploaded: 0, failed: 0, skipped: 0 };
  for (const filePath of files) {
    const camId = readCamId(filePath);
    if (!getRemoteForCam(camId)) {
      summary.skipped++;
      continue;
    }
    const res = await uploadRecording(filePath, camId, log);
    if (res.ok) summary.uploaded++;
    else if (res.skipped) summary.skipped++;
    else summary.failed++;
  }
  removeEmptyDirs(OUT_DIR);
  return summary;
}

module.exports = {
  camIndexFromId,
  getRemoteForCam,
  joinRemote,
  runRclone,
  uploadRecording,
  uploadPendingLocal,
};

if (require.main === module) {
  (async () => {
    const json = process.argv.includes("--json");
    const summary = await uploadPendingLocal(json ? () => {} : console.log);
    if (json) console.log(JSON.stringify(summary));
    process.exit(summary.failed ? 1 : 0);
  })();
}
