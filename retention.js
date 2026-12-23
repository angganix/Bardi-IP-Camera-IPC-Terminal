const fs = require("fs");
const os = require("os");
const path = require("path");
const { loadEnv, envNumber, envBool } = require("./config");
const { joinRemote, runRclone } = require("./uploader");
const telegram = require("./telegram");

loadEnv();

const GIB = 1024 * 1024 * 1024;
const LOCK_FILE = path.join(__dirname, "logs", "retention.lock");
const DEFAULT_MANIFEST = path.join(__dirname, "logs", "telegram-archive.jsonl");

function getRemotes() {
  const list = [];
  const add = (r) => {
    const s = String(r || "").trim();
    if (s && !list.includes(s)) list.push(s);
  };
  if (process.env.RETENTION_REMOTES) {
    for (const part of process.env.RETENTION_REMOTES.split(",")) add(part);
  }
  // fallback: all per-camera remotes from .env
  for (const [key, val] of Object.entries(process.env)) {
    if (/^(RCLONE_REMOTE_CAM\d+|BARDI_CAM\d+_RCLONE_REMOTE|RCLONE_REMOTE)$/.test(key)) {
      add(val);
    }
  }
  return list;
}

function getPolicy() {
  const maxGB = envNumber("STORAGE_MAX_GB", 15);
  const highWaterGB = envNumber("STORAGE_HIGH_WATER_GB", Math.max(0, maxGB - 1));
  const deleteGB = envNumber("STORAGE_DELETE_GB", 3);
  const targetGB = envNumber("STORAGE_TARGET_GB", Math.max(0, maxGB - deleteGB));
  return {
    maxBytes: Math.round(maxGB * GIB),
    highWaterBytes: Math.round(highWaterGB * GIB),
    deleteBytes: Math.round(deleteGB * GIB),
    targetBytes: Math.round(Math.min(maxGB, targetGB) * GIB),
  };
}

function fmtGB(bytes) {
  return `${(bytes / GIB).toFixed(2)} GB`;
}

function getArchiveConfig() {
  return {
    enabled: envBool("TELEGRAM_ARCHIVE_ENABLED", false),
    chatId: String(process.env.TELEGRAM_ARCHIVE_CHAT_ID || "").trim(),
    token: String(process.env.TELEGRAM_ARCHIVE_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || "").trim(),
    maxBytes: Math.round(envNumber("TELEGRAM_ARCHIVE_MAX_MB", 49) * 1024 * 1024),
    manifestPath: process.env.TELEGRAM_ARCHIVE_MANIFEST || DEFAULT_MANIFEST,
  };
}

function archiveKey(remote, f) {
  return `${remote}|${f.path}|${f.size}`;
}

function loadArchiveManifest(manifestPath) {
  const map = new Map();
  if (!manifestPath || !fs.existsSync(manifestPath)) return map;
  for (const line of fs.readFileSync(manifestPath, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry && entry.key) map.set(entry.key, entry);
    } catch (_) {}
  }
  return map;
}

function appendArchiveManifest(manifestPath, entry) {
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.appendFileSync(manifestPath, `${JSON.stringify(entry)}\n`);
}

async function archiveToTelegram(remote, f, archive, manifest, log) {
  if (!archive.chatId || !archive.token) {
    return { ok: false, error: "TELEGRAM_ARCHIVE_CHAT_ID / token belum diset" };
  }
  if (f.size > archive.maxBytes) {
    return {
      ok: false,
      error: `ukuran ${fmtGB(f.size)} melebihi batas Telegram ${(archive.maxBytes / 1024 / 1024).toFixed(0)} MB`,
    };
  }
  const key = archiveKey(remote, f);
  const existing = manifest.get(key);
  if (existing && existing.message_id) {
    log(`[archive] sudah ada di Telegram (message_id=${existing.message_id}), skip kirim ulang: ${remote}:${f.path}`);
    return { ok: true, alreadyArchived: true, entry: existing };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bardi-archive-"));
  const tmpPath = path.join(tmpDir, path.basename(f.path));
  try {
    log(`[archive] download ${remote}:${f.path} (${fmtGB(f.size)})`);
    const dl = await runRclone([
      "copyto",
      joinRemote(remote, f.path),
      tmpPath,
      "--retries", "2",
      "--low-level-retries", "3",
      "--contimeout", "30s",
      "--timeout", "10m",
    ], { timeoutMs: 15 * 60 * 1000 });
    if (!dl.ok) {
      const err = (dl.stderr || dl.stdout || `rc=${dl.code}`).trim().slice(0, 300);
      return { ok: false, error: `download gagal: ${err}` };
    }
    const stat = fs.statSync(tmpPath);
    if (stat.size !== f.size) {
      return { ok: false, error: `ukuran file lokal tidak cocok (${stat.size} != ${f.size})` };
    }
    const caption = [
      "🎥 Arsip Rekaman Bardi",
      `Remote: ${remote}`,
      `Path: ${f.path}`,
      `Ukuran: ${fmtGB(stat.size)}`,
    ].join("\n");
    const res = await telegram.sendDocument(archive.chatId, tmpPath, caption, {
      token: archive.token,
      filename: path.basename(f.path),
      mimeType: "video/mp4",
      timeoutMs: 5 * 60 * 1000,
    });
    if (!res.ok) {
      return { ok: false, error: `sendDocument gagal: ${res.error || "unknown"}` };
    }
    const result = res.data && res.data.result ? res.data.result : {};
    const doc = result.document || {};
    const entry = {
      key,
      remote,
      path: f.path,
      size: f.size,
      chat_id: archive.chatId,
      message_id: result.message_id || null,
      file_id: doc.file_id || null,
      file_unique_id: doc.file_unique_id || null,
      archived_at: new Date().toISOString(),
      deleted: false,
    };
    appendArchiveManifest(archive.manifestPath, entry);
    manifest.set(key, entry);
    log(`[archive] OK Telegram message_id=${entry.message_id}: ${remote}:${f.path}`);
    return { ok: true, entry };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

async function listRemoteFiles(remote) {
  const res = await runRclone([
    "lsjson",
    "--recursive",
    "--files-only",
    remote,
  ], { timeoutMs: 5 * 60 * 1000 });
  if (!res.ok) {
    throw new Error((res.stderr || res.stdout || `rclone lsjson rc=${res.code}`).trim().slice(0, 500));
  }
  const raw = (res.stdout || "").trim();
  if (!raw) return [];
  const arr = JSON.parse(raw);
  return arr
    .filter((f) => f && !f.IsDir && typeof f.Path === "string")
    .map((f) => ({
      path: f.Path,
      size: Number(f.Size) || 0,
      modTime: f.ModTime ? Date.parse(f.ModTime) : 0,
    }));
}

async function listRemotePaths(remote, extraArgs) {
  const res = await runRclone([
    "lsf",
    "--recursive",
    "--format", "p",
    ...extraArgs,
    remote,
  ], { timeoutMs: 5 * 60 * 1000 });
  if (!res.ok) {
    throw new Error((res.stderr || res.stdout || `rclone lsf rc=${res.code}`).trim().slice(0, 500));
  }
  return (res.stdout || "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

async function cleanupEmptyRemoteDirs(remote, { dryRun = false, log = console.log } = {}) {
  let dirs;
  let files;
  try {
    [dirs, files] = await Promise.all([
      listRemotePaths(remote, ["--dirs-only"]),
      listRemotePaths(remote, ["--files-only"]),
    ]);
  } catch (e) {
    log(`[retention] warning cek folder kosong ${remote}: ${e.message}`);
    return { removed: [], failed: 0, error: e.message };
  }

  const filePaths = files.map((p) => p.replace(/\/+$/, ""));
  const dirPaths = dirs.map((d) => d.replace(/\/+$/, "")).filter(Boolean);
  // Deepest first so child empty dirs are removed before their parent.
  dirPaths.sort((a, b) => {
    const depth = b.split("/").length - a.split("/").length;
    return depth !== 0 ? depth : b.localeCompare(a);
  });

  const removed = [];
  let failed = 0;
  for (const dir of dirPaths) {
    const prefix = `${dir}/`;
    // Never touch a directory that still contains any file (or has a child with files).
    if (filePaths.some((f) => f === dir || f.startsWith(prefix))) continue;
    const target = joinRemote(remote, dir);
    if (dryRun) {
      log(`[retention] DRY-RUN hapus folder kosong: ${target}`);
      removed.push(dir);
      continue;
    }
    const res = await runRclone([
      "rmdir",
      target,
      "--retries", "2",
      "--low-level-retries", "3",
      "--contimeout", "30s",
      "--timeout", "2m",
    ], { timeoutMs: 2 * 60 * 1000 });
    if (res.ok) {
      log(`[retention] hapus folder kosong: ${target}`);
      removed.push(dir);
    } else {
      const err = (res.stderr || res.stdout || `rc=${res.code}`).trim().slice(0, 300);
      if (/not empty|not found|directory not empty|contains/i.test(err)) continue;
      failed++;
      log(`[retention] gagal hapus folder kosong ${target}: ${err}`);
    }
  }
  if (removed.length) {
    log(`[retention] ${remote}: bersihkan ${removed.length} folder kosong`);
  }
  return { removed, failed };
}

async function applyRetentionToRemote(remote, policy, { dryRun = false, log = console.log, archive = null, manifest = null } = {}) {
  const archiveCfg = archive || getArchiveConfig();
  const manifestMap = manifest || loadArchiveManifest(archiveCfg.manifestPath);
  const files = await listRemoteFiles(remote);
  let total = files.reduce((s, f) => s + f.size, 0);
  log(`[retention] ${remote}: ${files.length} file, total ${fmtGB(total)} (high=${fmtGB(policy.highWaterBytes)}, target=${fmtGB(policy.targetBytes)}, max=${fmtGB(policy.maxBytes)})`);
  if (total <= policy.highWaterBytes) {
    log(`[retention] ${remote}: aman, tidak perlu hapus`);
    const cleanup = await cleanupEmptyRemoteDirs(remote, { dryRun, log });
    return { remote, before: total, after: total, deletedFiles: 0, freed: 0, skipped: true, cleanup };
  }

  // Oldest first by modification time; tie-break by path.
  files.sort((a, b) => (a.modTime - b.modTime) || a.path.localeCompare(b.path));
  let deletedFiles = 0;
  let freed = 0;
  const deleted = [];
  const archived = [];
  let archiveFailed = 0;

  for (const f of files) {
    if (total <= policy.targetBytes) break;
    const target = joinRemote(remote, f.path);
    if (dryRun) {
      if (archiveCfg.enabled) {
        log(`[archive] DRY-RUN kirim ke Telegram lalu hapus: ${target} (${fmtGB(f.size)})`);
      }
      log(`[retention] DRY-RUN hapus: ${target} (${fmtGB(f.size)})`);
    } else {
      if (archiveCfg.enabled) {
        const ar = await archiveToTelegram(remote, f, archiveCfg, manifestMap, log);
        if (!ar.ok) {
          archiveFailed++;
          log(`[archive] GAGAL arsip ${target}: ${ar.error}; file TIDAK dihapus dari remote`);
          break;
        }
        archived.push({ path: f.path, message_id: ar.entry ? ar.entry.message_id : null });
      }
      const res = await runRclone([
        "deletefile",
        target,
        "--drive-use-trash=false",
        "--retries", "2",
        "--low-level-retries", "5",
        "--contimeout", "30s",
        "--timeout", "5m",
      ], { timeoutMs: 5 * 60 * 1000 });
      if (!res.ok) {
        const err = (res.stderr || res.stdout || `rc=${res.code}`).trim().slice(0, 300);
        log(`[retention] GAGAL hapus ${target}: ${err}`);
        break;
      }
      if (archiveCfg.enabled) {
        const key = archiveKey(remote, f);
        const entry = manifestMap.get(key);
        if (entry) {
          entry.deleted = true;
          entry.deleted_at = new Date().toISOString();
          appendArchiveManifest(archiveCfg.manifestPath, entry);
        }
        log(`[archive] terarsip & hapus remote: ${target}`);
      } else {
        log(`[retention] hapus: ${target} (${fmtGB(f.size)})`);
      }
    }
    total -= f.size;
    freed += f.size;
    deletedFiles++;
    deleted.push({ path: f.path, size: f.size });
  }

  log(`[retention] ${remote}: selesai hapus ${deletedFiles} file (${fmtGB(freed)}), sisa ${fmtGB(total)}${archiveCfg.enabled ? `, arsip Telegram=${archived.length}, gagal=${archiveFailed}` : ""}`);
  const cleanup = await cleanupEmptyRemoteDirs(remote, { dryRun, log });
  return { remote, before: total + freed, after: total, deletedFiles, freed, skipped: false, deleted, archived, archiveFailed, cleanup };
}

function acquireLock() {
  fs.mkdirSync(path.dirname(LOCK_FILE), { recursive: true });
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(LOCK_FILE, "wx");
      fs.writeFileSync(fd, String(process.pid));
      fs.closeSync(fd);
      return true;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let pid = NaN;
      try { pid = parseInt(fs.readFileSync(LOCK_FILE, "utf8"), 10); } catch (_) {}
      let alive = false;
      if (pid) {
        try { process.kill(pid, 0); alive = true; } catch (err) { if (err.code === "EPERM") alive = true; }
      }
      if (alive) return false;
      try { fs.unlinkSync(LOCK_FILE); } catch (_) {}
    }
  }
  return false;
}

function releaseLock() {
  try { fs.unlinkSync(LOCK_FILE); } catch (_) {}
}

async function runRetention(options = {}) {
  loadEnv();
  const log = options.log || console.log;
  const dryRun = Boolean(options.dryRun);
  const policy = getPolicy();
  const remotes = options.remotes || getRemotes();
  if (!remotes.length) {
    log("[retention] tidak ada remote rclone terkonfigurasi (set RCLONE_REMOTE_CAM0/RCLONE_REMOTE_CAM1 atau RETENTION_REMOTES)");
    return { dryRun, policy, results: [] };
  }
  const results = [];
  for (const remote of remotes) {
    try {
      results.push(await applyRetentionToRemote(remote, policy, { dryRun, log }));
    } catch (e) {
      log(`[retention] ERROR ${remote}: ${e.message}`);
      results.push({ remote, error: e.message });
    }
  }
  return { dryRun, policy, results };
}

module.exports = {
  getRemotes,
  getPolicy,
  getArchiveConfig,
  loadArchiveManifest,
  archiveKey,
  archiveToTelegram,
  listRemoteFiles,
  cleanupEmptyRemoteDirs,
  applyRetentionToRemote,
  runRetention,
};

if (require.main === module) {
  (async () => {
    const dryRun = process.argv.includes("--dry-run");
    const json = process.argv.includes("--json");
    if (!acquireLock()) {
      console.error("[retention] skip: proses retensi lain masih jalan");
      process.exit(0);
    }
    let code = 0;
    try {
      const res = await runRetention({ dryRun, log: json ? () => {} : console.log });
      if (json) console.log(JSON.stringify(res));
      if (res.results.some((r) => r.error)) code = 1;
    } catch (e) {
      console.error(`[retention] fatal: ${e.message}`);
      code = 1;
    } finally {
      releaseLock();
    }
    process.exit(code);
  })();
}
