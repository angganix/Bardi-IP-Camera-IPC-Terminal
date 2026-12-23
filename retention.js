const { loadEnv, envNumber } = require("./config");
const { joinRemote, runRclone } = require("./uploader");

loadEnv();

const GIB = 1024 * 1024 * 1024;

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

async function applyRetentionToRemote(remote, policy, { dryRun = false, log = console.log } = {}) {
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

  for (const f of files) {
    if (total <= policy.targetBytes) break;
    const target = joinRemote(remote, f.path);
    if (dryRun) {
      log(`[retention] DRY-RUN hapus: ${target} (${fmtGB(f.size)})`);
    } else {
      const res = await runRclone([
        "deletefile",
        target,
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
      log(`[retention] hapus: ${target} (${fmtGB(f.size)})`);
    }
    total -= f.size;
    freed += f.size;
    deletedFiles++;
    deleted.push({ path: f.path, size: f.size });
  }

  log(`[retention] ${remote}: selesai hapus ${deletedFiles} file (${fmtGB(freed)}), sisa ${fmtGB(total)}`);
  const cleanup = await cleanupEmptyRemoteDirs(remote, { dryRun, log });
  return { remote, before: total + freed, after: total, deletedFiles, freed, skipped: false, deleted, cleanup };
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

module.exports = { getRemotes, getPolicy, listRemoteFiles, cleanupEmptyRemoteDirs, applyRetentionToRemote, runRetention };

if (require.main === module) {
  (async () => {
    const dryRun = process.argv.includes("--dry-run");
    const json = process.argv.includes("--json");
    const res = await runRetention({ dryRun, log: json ? () => {} : console.log });
    if (json) console.log(JSON.stringify(res));
    const failed = res.results.some((r) => r.error);
    process.exit(failed ? 1 : 0);
  })();
}
