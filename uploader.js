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
  return rel ? `${base}/${rel}` : base;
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
  const filename = path.basename(localPath);
  const remoteDest = joinRemote(remoteBase, filename);
  const retries = Math.max(1, parseInt(process.env.RCLONE_UPLOAD_RETRIES || "3", 10) || 3);
  let lastErr = "";
  for (let attempt = 1; attempt <= retries; attempt++) {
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
      log(`[upload:${camId}] OK (move): ${filename} -> ${remoteDest}`);
      return { ok: true, remoteDest };
    }
    lastErr = (res.stderr || res.stdout || `rc=${res.code}`).trim().slice(0, 500);
    log(`[upload:${camId}] gagal attempt ${attempt}: ${lastErr}`);
    if (attempt < retries) {
      await new Promise((r) => setTimeout(r, 5000 * attempt));
    }
  }
  log(`[upload:${camId}] GAGAL upload ${filename}; file tetap di lokal untuk retry berikutnya`);
  return { ok: false, error: lastErr };
}

async function uploadPendingLocal(log = console.log) {
  if (!fs.existsSync(OUT_DIR)) return { uploaded: 0, failed: 0, skipped: 0 };
  const files = fs.readdirSync(OUT_DIR)
    .filter((f) => f.toLowerCase().endsWith(".mp4"))
    .sort();
  const summary = { uploaded: 0, failed: 0, skipped: 0 };
  for (const f of files) {
    const m = f.match(/bardi_cam(\d+)_/);
    const camId = m ? `cam${m[1]}` : `cam${camIndexFromId("")}`;
    if (!getRemoteForCam(camId)) {
      summary.skipped++;
      continue;
    }
    const res = await uploadRecording(path.join(OUT_DIR, f), camId, log);
    if (res.ok) summary.uploaded++;
    else if (res.skipped) summary.skipped++;
    else summary.failed++;
  }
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
