const fs = require("fs");
const path = require("path");

/**
 * Load key=value pairs from .env into process.env without overriding
 * variables that were already set by the parent process / CLI.
 */
function loadEnv(file = path.join(__dirname, ".env")) {
  if (!fs.existsSync(file)) return;
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (_) {
    return;
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!key) continue;
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    val = val.replace(/\\n/g, "\n");
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

function envBool(name, defaultValue = false) {
  const v = process.env[name];
  if (v === undefined || v === "") return defaultValue;
  return ["1", "true", "yes", "on", "ya"].includes(String(v).trim().toLowerCase());
}

function envNumber(name, defaultValue) {
  const v = process.env[name];
  if (v === undefined || v === "") return defaultValue;
  const n = Number(v);
  return Number.isFinite(n) ? n : defaultValue;
}

function parseCameraIndexes() {
  const raw = process.env.BARDI_CAMERAS || process.env.BARDI_CAM_INDEX || "0";
  const out = [];
  for (const part of String(raw).split(",")) {
    const n = parseInt(part.trim(), 10);
    if (Number.isInteger(n) && n >= 0 && !out.includes(n)) out.push(n);
  }
  return out.length ? out : [0];
}

module.exports = { loadEnv, envBool, envNumber, parseCameraIndexes };
