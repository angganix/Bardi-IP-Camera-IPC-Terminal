const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const puppeteer = require("puppeteer-core");
const { Muxer, ArrayBufferTarget } = require("mp4-muxer");
const { loadEnv, envBool, envNumber } = require("./config");
const telegram = require("./telegram");
const { uploadRecording } = require("./uploader");

loadEnv();

const URL = "https://ipc.bardi.co.id/playback";
const CHROME_PATH = "/usr/bin/google-chrome";
const PROFILE_DIR = process.env.BARDI_PROFILE_DIR
  ? path.resolve(process.env.BARDI_PROFILE_DIR)
  : path.join(__dirname, ".chrome-profile");
const OUT_DIR = path.join(__dirname, "recordings");
// Optional: record a single camera per process (avoids 2nd offer racing MQTT reconnect)
const CAM_INDEX = process.env.BARDI_CAM_INDEX !== undefined ? parseInt(process.env.BARDI_CAM_INDEX, 10) : null;
const CAM_ID_OFFSET = process.env.BARDI_CAM_ID_OFFSET ? parseInt(process.env.BARDI_CAM_ID_OFFSET, 10) : 0;
const CAM_LABEL = Number.isFinite(CAM_INDEX) ? `cam${CAM_INDEX}` : `cam${CAM_ID_OFFSET}`;

const args = process.argv.slice(2);
const isTest = args.includes("--test");
const useHeadless = args.includes("--headless");
const durationArgIdx = args.indexOf("--duration");
const durationSec = durationArgIdx !== -1 ? parseInt(args[durationArgIdx + 1], 10) : (isTest ? 60 : 0);
const segmentSec = Math.min(300, Math.max(5, envNumber("RECORD_SEGMENT_SEC", 300))); // max 5 menit
const MIN_SEGMENT_SEC = Math.max(0, envNumber("MIN_SEGMENT_SEC", segmentSec));
const RTP_WATCHDOG_MS = Math.max(20000, envNumber("RTP_WATCHDOG_SEC", 30) * 1000);
const RECONNECT_DEBOUNCE_MS = Math.max(0, envNumber("RECONNECT_DEBOUNCE_SEC", 2) * 1000);
const RECONNECT_GRACE_MS = Math.max(0, envNumber("RECONNECT_GRACE_SEC", 25) * 1000);
const maxSegments = envNumber("MAX_LOCAL_SEGMENTS", 288);
const ENABLE_UPLOAD = envBool("ENABLE_RCLONE_UPLOAD", true) && (!isTest || envBool("UPLOAD_IN_TEST", false));
const ENABLE_QR = envBool("BARDI_ENABLE_TELEGRAM_QR", true);
const ENABLE_KEEPALIVE = envBool("SESSION_KEEPALIVE", true);
const KEEPALIVE_MS = Math.max(60, envNumber("SESSION_KEEPALIVE_SEC", 300)) * 1000;
const QR_CHECK_MS = Math.max(3, envNumber("QR_CHECK_SEC", 3)) * 1000;
const QR_ROTATE_MS = Math.max(60, envNumber("QR_ROTATE_SEC", 240)) * 1000;

const VIDEO_CLOCK = 90000;
const SAMPLE_RATE = 8000;
const AUDIO_OUT_RATE = 16000;
const AUDIO_BITRATE = "48k";

const pendingUploads = new Set();
let lastUploadResult = null;

function queueUpload(localPath, camId) {
  if (!ENABLE_UPLOAD) return null;
  const p = uploadRecording(localPath, camId, console.log)
    .then((res) => {
      lastUploadResult = {
        ok: Boolean(res.ok),
        skipped: Boolean(res.skipped),
        file: path.basename(localPath),
        remote: res.remoteDest || null,
        error: res.error || null,
        at: Date.now(),
      };
      if (process.send) {
        try {
          process.send({
            type: "state",
            data: { pendingUploads: pendingUploads.size, lastUpload: lastUploadResult },
          });
        } catch (_) {}
      }
      return res;
    })
    .catch((e) => {
      lastUploadResult = {
        ok: false,
        file: path.basename(localPath),
        error: e.message,
        at: Date.now(),
      };
      console.log(`[upload:${camId}] error: ${e.message}`);
      return { ok: false, error: e.message };
    });
  pendingUploads.add(p);
  if (process.send) {
    try {
      process.send({ type: "state", data: { pendingUploads: pendingUploads.size } });
    } catch (_) {}
  }
  p.finally(() => {
    pendingUploads.delete(p);
    if (process.send) {
      try {
        process.send({ type: "state", data: { pendingUploads: pendingUploads.size } });
      } catch (_) {}
    }
  });
  return p;
}

async function waitPendingUploads() {
  if (!pendingUploads.size) return;
  console.log(`[upload] menunggu ${pendingUploads.size} upload selesai...`);
  await Promise.allSettled([...pendingUploads]);
}

fs.mkdirSync(PROFILE_DIR, { recursive: true });
fs.mkdirSync(OUT_DIR, { recursive: true });

function pad2(n) {
  return String(n).padStart(2, "0");
}

function segmentStamp(date = new Date()) {
  return {
    dateDir: `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`,
    fileName: `jam-${pad2(date.getHours())}-${pad2(date.getMinutes())}-${pad2(date.getSeconds())}.mp4`,
  };
}

function metaPathFor(localPath) {
  return path.join(path.dirname(localPath), `.${path.basename(localPath)}.json`);
}

// Write a segment to a per-process temp file, then atomically claim a unique
// final name with linkSync (fails with EEXIST if another camera already used
// the same second). Prevents two cameras clobbering the same .part/.mp4.
function claimSegmentFile(dayDir, stamp, camId, buffer) {
  const base = stamp.fileName.replace(/\.mp4$/i, "");
  const tmpPath = path.join(dayDir, `.${base}.${camId}.${process.pid}.part`);
  fs.writeFileSync(tmpPath, buffer);
  let lastErr = null;
  for (let n = 0; n <= 50; n++) {
    const name = n === 0 ? stamp.fileName : `${base}-${camId}${n === 1 ? "" : `-${n}`}.mp4`;
    const outPath = path.join(dayDir, name);
    try {
      fs.linkSync(tmpPath, outPath);
      fs.unlinkSync(tmpPath);
      return outPath;
    } catch (e) {
      lastErr = e;
      if (e.code === "EEXIST") continue;
      try {
        if (fs.existsSync(outPath)) continue;
        fs.renameSync(tmpPath, outPath);
        return outPath;
      } catch (e2) {
        lastErr = e2;
        break;
      }
    }
  }
  try { fs.unlinkSync(tmpPath); } catch (_) {}
  throw lastErr || new Error("gagal menentukan nama file segmen unik");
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

function removeEmptySubdirs(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const full = path.join(dir, entry.name);
    removeEmptySubdirs(full);
    try {
      if (fs.readdirSync(full).length === 0) fs.rmdirSync(full);
    } catch (_) {}
  }
}

function cleanupOldSegments(dir, keepCount) {
  const now = Date.now();
  for (const f of walkFiles(dir)) {
    if (f.endsWith(".part")) {
      try {
        if (now - fs.statSync(f).mtimeMs > 60 * 60 * 1000) fs.unlinkSync(f);
      } catch (_) {}
    }
  }
  const files = walkFiles(dir)
    .filter((f) => f.endsWith(".mp4") || f.endsWith(".hevc"))
    .map((f) => ({ path: f, name: path.relative(dir, f), mtime: fs.statSync(f).mtimeMs }))
    .sort((a, b) => a.mtime - b.mtime);

  while (files.length > keepCount) {
    const oldest = files.shift();
    try {
      fs.unlinkSync(oldest.path);
      try { fs.unlinkSync(metaPathFor(oldest.path)); } catch (_) {}
      console.log(`[loop] deleted old segment: ${oldest.name}`);
    } catch (_) {}
  }
  removeEmptySubdirs(dir);
}

// ---------- RTP / HEVC helpers ----------

function parseRtpPacket(pkt) {
  if (!pkt || pkt.length < 12) return null;
  const version = (pkt[0] >> 6) & 0x03;
  if (version !== 2) return null;
  const hasPadding = (pkt[0] >> 5) & 0x01;
  const hasExtension = (pkt[0] >> 4) & 0x01;
  const csrcCount = pkt[0] & 0x0f;
  let offset = 12 + csrcCount * 4;
  if (offset >= pkt.length) return null;
  if (hasExtension) {
    if (offset + 4 > pkt.length) return null;
    const extLen = pkt.readUInt16BE(offset + 2) * 4;
    offset += 4 + extLen;
  }
  let end = pkt.length;
  if (hasPadding && end > offset) {
    const padLen = pkt[end - 1];
    if (padLen > 0 && padLen <= end - offset) end -= padLen;
  }
  if (end <= offset) return null;
  return {
    seq: pkt.readUInt16BE(2),
    ts: pkt.readUInt32BE(4),
    ssrc: pkt.readUInt32BE(8) >>> 0,
    payload: pkt.subarray(offset, end),
  };
}

function rbspUnescape(buf) {
  const out = [];
  for (let i = 0; i < buf.length; i++) {
    if (i >= 2 && buf[i] === 3 && buf[i - 1] === 0 && buf[i - 2] === 0) continue;
    out.push(buf[i]);
  }
  return Buffer.from(out);
}

class BitReader {
  constructor(buf) { this.buf = buf; this.pos = 0; }
  u(n) {
    let v = 0;
    for (let i = 0; i < n; i++) {
      const byte = this.buf[this.pos >> 3];
      const bit = (byte >> (7 - (this.pos & 7))) & 1;
      v = (v << 1) | bit;
      this.pos++;
    }
    return v;
  }
  ue() {
    let zeros = 0;
    while (this.u(1) === 0) zeros++;
    if (zeros === 0) return 0;
    return ((1 << zeros) - 1) + this.u(zeros);
  }
}

function parseSps(spsNal) {
  const rbsp = rbspUnescape(spsNal.subarray(2));
  const maxSubLayersMinus1 = (rbsp[0] >> 1) & 0x07;
  const temporalIdNesting = rbsp[0] & 1;
  const profileByte = rbsp[1];
  const compat = rbsp.subarray(2, 6);
  const constraint = rbsp.subarray(6, 12);
  const levelIdc = rbsp[12];
  const br = new BitReader(rbsp);
  br.pos = 8 + 12 * 8; // skip first byte + profile_tier_level (12 bytes, single layer)
  br.ue(); // sps_seq_parameter_set_id
  const chromaFormat = br.ue();
  if (chromaFormat === 3) br.u(1);
  const width = br.ue();
  const height = br.ue();
  const conformanceWindow = br.u(1);
  let cropLeft = 0, cropRight = 0, cropTop = 0, cropBottom = 0;
  if (conformanceWindow) {
    cropLeft = br.ue(); cropRight = br.ue(); cropTop = br.ue(); cropBottom = br.ue();
  }
  const bitDepthLumaMinus8 = br.ue();
  const bitDepthChromaMinus8 = br.ue();
  const subWidthC = (chromaFormat === 1 || chromaFormat === 2) ? 2 : 1;
  const subHeightC = (chromaFormat === 1) ? 2 : 1;
  const codedWidth = width - subWidthC * (cropLeft + cropRight);
  const codedHeight = height - subHeightC * (cropTop + cropBottom);
  return {
    profileByte, compat, constraint, levelIdc,
    chromaFormat, bitDepthLumaMinus8, bitDepthChromaMinus8,
    width: codedWidth || width, height: codedHeight || height,
    maxSubLayersMinus1, temporalIdNesting,
  };
}

function buildHvcC(vps, sps, pps) {
  const info = parseSps(sps);
  const out = [];
  out.push(1); // configurationVersion
  out.push(info.profileByte);
  out.push(...info.compat);
  out.push(...info.constraint);
  out.push(info.levelIdc);
  out.push(0xf0, 0x00); // min_spatial_segmentation_idc = 0
  out.push(0xfc); // parallelismType = 0
  out.push(0xfc | (info.chromaFormat & 3));
  out.push(0xf8 | (info.bitDepthLumaMinus8 & 7));
  out.push(0xf8 | (info.bitDepthChromaMinus8 & 7));
  out.push(0x00, 0x00); // avgFrameRate
  const numTemporalLayers = (info.maxSubLayersMinus1 + 1) & 7;
  out.push((numTemporalLayers << 3) | ((info.temporalIdNesting & 1) << 2) | 3);
  const arrays = [[32, vps], [33, sps], [34, pps]];
  out.push(arrays.length);
  for (const [type, nal] of arrays) {
    out.push(0x80 | (type & 0x3f));
    out.push(0, 1);
    out.push((nal.length >> 8) & 0xff, nal.length & 0xff);
    out.push(...nal);
  }
  return { hvcC: Uint8Array.from(out), width: info.width, height: info.height };
}

function wrapNalsForMp4(nals) {
  const parts = [];
  for (const n of nals) {
    const nal = n.data;
    const len = Buffer.alloc(4);
    len.writeUInt32BE(nal.length);
    parts.push(len, nal);
  }
  return Buffer.concat(parts);
}

// ---------- Audio helpers ----------

const ADTS_SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

function parseAdtsFrames(buf) {
  const frames = [];
  let off = 0;
  let header = null;
  while (off + 7 <= buf.length) {
    if (buf[off] !== 0xff || (buf[off + 1] & 0xf0) !== 0xf0) { off++; continue; }
    const protectionAbsent = buf[off + 1] & 1;
    const hdrLen = protectionAbsent ? 7 : 9;
    const profile = (buf[off + 2] >> 6) & 3;
    const sfi = (buf[off + 2] >> 2) & 0x0f;
    const channels = ((buf[off + 2] & 1) << 2) | ((buf[off + 3] >> 6) & 3);
    const frameLen = ((buf[off + 3] & 3) << 11) | (buf[off + 4] << 3) | ((buf[off + 5] >> 5) & 7);
    if (frameLen < hdrLen || off + frameLen > buf.length) break;
    if (!header) header = { profile, sfi, channels };
    frames.push(buf.subarray(off + hdrLen, off + frameLen));
    off += frameLen;
  }
  if (!header) return { frames: [], sampleRate: 0, channels: 0, asc: null };
  const sampleRate = ADTS_SAMPLE_RATES[header.sfi] || AUDIO_OUT_RATE;
  const objectType = header.profile + 1; // ADTS profile 1 = AAC LC
  const ascBits = (objectType << 11) | (header.sfi << 7) | (header.channels << 3);
  const asc = Uint8Array.from([(ascBits >> 8) & 0xff, ascBits & 0xff]);
  return { frames, sampleRate, channels: header.channels, asc };
}

// ---------- Camera recorder (RTP assembler + MP4 muxer) ----------

function createCamRecorder(camId) {
  let vSsrc = null;
  let aSsrc = null;

  let videoSeq = null;
  let audioSeq = null;

  let pendingParams = [];
  let curFrame = null;
  let fu = null;
  let needKey = false;
  let savedVps = null;
  let savedSps = null;
  let savedPps = null;

  let frames = [];
  let audioChunks = [];
  let audioSamples = 0;
  let audioAnchor = Infinity;
  let lastFrameRtpTs = null;
  let elapsedTicks = 0;
  let segmentStartStamp = null;
  let resyncNextFrame = false;
  let resyncAudio = false;
  let stallGapsMs = 0;

  let packets = 0;
  let videoPackets = 0;
  let audioPackets = 0;
  let bytesReceived = 0;
  let droppedFrames = 0;
  let lostVideoPackets = 0;
  let lostAudioPackets = 0;
  let loggedRecording = false;
  let muxedSegments = 0;

  function logOnceRecording() {
    if (!loggedRecording) {
      loggedRecording = true;
      console.log(`[rec:${camId}] capturing 2K HEVC + audio -> ${OUT_DIR}`);
    }
  }

  function finishFrame() {
    const f = curFrame;
    curFrame = null;
    if (!f || !f.hasVcl) return;
    if (f.corrupt || (needKey && !f.key)) {
      droppedFrames++;
      return;
    }
    if (f.key) needKey = false;

    if (resyncNextFrame) {
      resyncNextFrame = false;
      lastFrameRtpTs = f.ts;
    }

    if (!isTest && frames.length > 0) {
      let delta = 0;
      if (lastFrameRtpTs !== null) {
        delta = (f.ts - lastFrameRtpTs) >>> 0;
        if (delta > 0x80000000) delta = 0;
      }
      if (f.key && elapsedTicks + delta >= segmentSec * VIDEO_CLOCK) {
        flushSegment();
      }
    }

    if (lastFrameRtpTs === null) {
      elapsedTicks = 0;
      lastFrameRtpTs = f.ts;
    } else {
      let delta = (f.ts - lastFrameRtpTs) >>> 0;
      if (delta > 0x80000000) delta = 0;
      elapsedTicks += delta;
      lastFrameRtpTs = f.ts;
    }
    f.rtpTicks = elapsedTicks;
    if (segmentStartStamp === null) segmentStartStamp = segmentStamp();
    frames.push(f);
    logOnceRecording();
  }

  function handleCompleteNal(nt, nal, ts, arrival) {
    if (nt === 32) { savedVps = nal; pendingParams.push({ type: nt, data: nal }); return; }
    if (nt === 33) { savedSps = nal; pendingParams.push({ type: nt, data: nal }); return; }
    if (nt === 34) { savedPps = nal; pendingParams.push({ type: nt, data: nal }); return; }
    if (nt === 39 || nt === 40) { pendingParams.push({ type: nt, data: nal }); return; }
    if (nt >= 0 && nt <= 31) {
      const firstSlice = nal.length > 2 ? (nal[2] >> 7) & 1 : 1;
      if (curFrame && curFrame.hasVcl && (firstSlice === 1 || curFrame.ts !== ts)) {
        finishFrame();
      }
      if (!curFrame) {
        curFrame = {
          ts,
          arrival,
          nals: pendingParams,
          hasVcl: false,
          key: false,
          corrupt: false,
        };
        pendingParams = [];
        if (firstSlice !== 1) curFrame.corrupt = true;
      }
      curFrame.nals.push({ type: nt, data: nal });
      curFrame.hasVcl = true;
      if (nt >= 16 && nt <= 23) curFrame.key = true;
    }
  }

  function handleVideoPacket(rtp, arrival) {
    if (videoSeq !== null) {
      const d = (rtp.seq - videoSeq) & 0xffff;
      if (d === 0) return;
      if (d >= 0x8000) return; // old/out-of-order duplicate
      if (d > 1) {
        lostVideoPackets += d - 1;
        needKey = true;
        if (curFrame) curFrame.corrupt = true;
        fu = null;
      }
    }
    videoSeq = rtp.seq;
    videoPackets++;
    packets++;
    bytesReceived += rtp.payload.length;

    const p = rtp.payload;
    if (p.length < 1) return;
    const nt = (p[0] >> 1) & 0x3f;

    if (nt !== 49 && fu) {
      // FU without end before next NAL/frame
      needKey = true;
      if (curFrame) curFrame.corrupt = true;
      fu = null;
    }

    if (nt <= 47) {
      handleCompleteNal(nt, Buffer.from(p), rtp.ts, arrival);
      return;
    }

    if (nt === 48) {
      let q = 2;
      while (q + 2 <= p.length) {
        const len = p.readUInt16BE(q);
        q += 2;
        if (len > 0 && q + len <= p.length) {
          const nal = Buffer.from(p.subarray(q, q + len));
          handleCompleteNal((nal[0] >> 1) & 0x3f, nal, rtp.ts, arrival);
        }
        q += len;
      }
      return;
    }

    if (nt === 49 && p.length >= 3) {
      const h = p[2];
      const startBit = (h & 0x80) !== 0;
      const endBit = (h & 0x40) !== 0;
      const fuType = h & 0x3f;

      if (startBit) {
        if (fu && !fu.corrupt) {
          needKey = true;
          if (curFrame) curFrame.corrupt = true;
        }
        const hdr0 = (p[0] & 0x81) | ((fuType & 0x3f) << 1);
        fu = {
          ts: rtp.ts,
          arrival,
          type: fuType,
          parts: [Buffer.from([hdr0, p[1]]), Buffer.from(p.subarray(3))],
        };
      } else if (fu && fu.ts === rtp.ts) {
        fu.parts.push(Buffer.from(p.subarray(3)));
      } else {
        needKey = true;
        if (curFrame) curFrame.corrupt = true;
        fu = null;
      }

      if (endBit && fu) {
        const done = fu;
        fu = null;
        const nal = Buffer.concat(done.parts);
        handleCompleteNal(done.type, nal, done.ts, done.arrival);
      }
    }
  }

  function handleAudioPacket(rtp, arrival) {
    if (resyncAudio) {
      resyncAudio = false;
      audioSeq = rtp.seq;
      const anchor = arrival - (audioSamples / SAMPLE_RATE) * 1000;
      if (anchor < audioAnchor) audioAnchor = anchor;
      audioChunks.push(Buffer.from(rtp.payload));
      audioSamples += Math.floor(rtp.payload.length / 2);
      audioPackets++;
      packets++;
      bytesReceived += rtp.payload.length;
      return;
    }
    if (audioSeq !== null) {
      const d = (rtp.seq - audioSeq) & 0xffff;
      if (d === 0) return;
      if (d >= 0x8000) return;
      if (d > 1) {
        const missing = d - 1;
        lostAudioPackets += missing;
        const samplesPerPacket = Math.max(1, Math.floor(rtp.payload.length / 2));
        const missingSamples = missing * samplesPerPacket;
        audioChunks.push(Buffer.alloc(missingSamples * 2));
        audioSamples += missingSamples;
      }
    }
    audioSeq = rtp.seq;
    audioPackets++;
    packets++;
    bytesReceived += rtp.payload.length;

    const anchor = arrival - (audioSamples / SAMPLE_RATE) * 1000;
    if (anchor < audioAnchor) audioAnchor = anchor;
    audioChunks.push(Buffer.from(rtp.payload));
    audioSamples += Math.floor(rtp.payload.length / 2);
  }

  function muxSegment(segFrames, pcm, segAudioAnchor, stamp) {
    if (segFrames.length === 0) return;
    let vps = savedVps, sps = savedSps, pps = savedPps;
    for (const f of segFrames) {
      for (const n of f.nals) {
        if (n.type === 32 && !vps) vps = n.data;
        else if (n.type === 33 && !sps) sps = n.data;
        else if (n.type === 34 && !pps) pps = n.data;
      }
      if (vps && sps && pps) break;
    }
    if (!vps || !sps || !pps) {
      console.log(`[mux:${camId}] missing VPS/SPS/PPS, cannot mux`);
      return;
    }
    let hvcInfo;
    try {
      hvcInfo = buildHvcC(vps, sps, pps);
    } catch (e) {
      console.log(`[mux:${camId}] hvcC error: ${e.message}`);
      return;
    }

    // timing: handle duplicate RTP timestamps by spreading them over the next interval
    const deltas = [];
    for (let i = 1; i < segFrames.length; i++) {
      const d = segFrames[i].rtpTicks - segFrames[i - 1].rtpTicks;
      if (d > 0) deltas.push(d);
    }
    deltas.sort((a, b) => a - b);
    const nominalTicks = deltas.length ? deltas[Math.floor(deltas.length / 2)] : 4500;
    const timing = [];
    let i = 0;
    while (i < segFrames.length) {
      let j = i + 1;
      while (j < segFrames.length && segFrames[j].rtpTicks === segFrames[i].rtpTicks) j++;
      const k = j - i;
      const base = segFrames[i].rtpTicks;
      let interval;
      if (j < segFrames.length) interval = segFrames[j].rtpTicks - base;
      else interval = nominalTicks * k;
      if (!(interval > 0)) interval = nominalTicks * k;
      for (let m = 0; m < k; m++) {
        const ptsTicks = base + (interval * m) / k;
        const durTicks = interval / k;
        timing.push({
          frame: segFrames[i + m],
          ptsUs: Math.round((ptsTicks / VIDEO_CLOCK) * 1e6),
          durUs: Math.max(1000, Math.round((durTicks / VIDEO_CLOCK) * 1e6)),
        });
      }
      i = j;
    }

    // A/V alignment using earliest-arrival anchors
    const lastTiming = timing[timing.length - 1];
    const videoDurationUs = lastTiming ? lastTiming.ptsUs + lastTiming.durUs : 0;
    const videoDurationSec = videoDurationUs / 1e6;
    const coveredSec = videoDurationSec + stallGapsMs / 1000;
    stallGapsMs = 0;
    if (!isTest && coveredSec < Math.max(0, MIN_SEGMENT_SEC - 2)) {
      console.log(`[skip:${camId}] segmen terlalu pendek (${coveredSec.toFixed(3)}s < ${MIN_SEGMENT_SEC}s), buang`);
      return null;
    }
    let vAnchor = Infinity;
    for (const f of segFrames) {
      const a = f.arrival - (f.rtpTicks / VIDEO_CLOCK) * 1000;
      if (a < vAnchor) vAnchor = a;
    }
    let pcmOut = pcm;
    let offsetSec = 0;
    if (pcmOut && pcmOut.length >= 2 && Number.isFinite(segAudioAnchor) && Number.isFinite(vAnchor)) {
      offsetSec = (segAudioAnchor - vAnchor) / 1000;
      const shiftSamples = Math.round(offsetSec * SAMPLE_RATE);
      if (shiftSamples > 0) {
        pcmOut = Buffer.concat([Buffer.alloc(shiftSamples * 2), pcmOut]);
      } else if (shiftSamples < 0) {
        pcmOut = pcmOut.subarray(Math.min(pcmOut.length, -shiftSamples * 2));
      }
    }
    // Keep audio exactly inside the video timeline so the file doesn't have
    // an audio-only tail (players would freeze the last video frame there).
    if (pcmOut && pcmOut.length >= 2 && videoDurationSec > 0) {
      const targetSamples = Math.round(videoDurationSec * SAMPLE_RATE);
      const currentSamples = Math.floor(pcmOut.length / 2);
      if (currentSamples > targetSamples) {
        pcmOut = pcmOut.subarray(0, targetSamples * 2);
      } else if (currentSamples < targetSamples) {
        pcmOut = Buffer.concat([
          pcmOut,
          Buffer.alloc((targetSamples - currentSamples) * 2),
        ]);
      }
    }

    let audioData = null;
    if (pcmOut && pcmOut.length >= 2) {
      const tmpBase = path.join(os.tmpdir(), `bardi_${camId}_${process.pid}_${Date.now()}`);
      const pcmPath = `${tmpBase}.pcm`;
      const aacPath = `${tmpBase}.aac`;
      try {
        fs.writeFileSync(pcmPath, pcmOut);
        const r = spawnSync("ffmpeg", [
          "-y", "-v", "error",
          "-f", "s16le", "-ar", String(SAMPLE_RATE), "-ac", "1", "-i", pcmPath,
          "-af", `aresample=${AUDIO_OUT_RATE}`,
          "-c:a", "aac", "-b:a", AUDIO_BITRATE,
          "-f", "adts", aacPath,
        ], { timeout: 60000 });
        if (r.status === 0 && fs.existsSync(aacPath)) {
          const adts = fs.readFileSync(aacPath);
          audioData = parseAdtsFrames(adts);
        } else {
          console.log(`[mux:${camId}] audio encode failed: ${(r.stderr || "").toString().slice(0, 200)}`);
        }
      } catch (e) {
        console.log(`[mux:${camId}] audio encode error: ${e.message}`);
      } finally {
        try { fs.unlinkSync(pcmPath); } catch (_) {}
        try { fs.unlinkSync(aacPath); } catch (_) {}
      }
    }

    try {
      const target = new ArrayBufferTarget();
      const muxOptions = {
        target,
        video: { codec: "hevc", width: hvcInfo.width, height: hvcInfo.height },
        fastStart: "in-memory",
      };
      const hasAudio = audioData && audioData.frames.length > 0;
      if (hasAudio) {
        muxOptions.audio = {
          codec: "aac",
          numberOfChannels: audioData.channels || 1,
          sampleRate: audioData.sampleRate || AUDIO_OUT_RATE,
        };
      }
      const muxer = new Muxer(muxOptions);

      const videoMeta = {
        decoderConfig: {
          codec: "hvc1.1.6.L150.90",
          description: hvcInfo.hvcC,
          codedWidth: hvcInfo.width,
          codedHeight: hvcInfo.height,
        },
      };
      for (let idx = 0; idx < timing.length; idx++) {
        const t = timing[idx];
        const data = wrapNalsForMp4(t.frame.nals);
        muxer.addVideoChunkRaw(
          data,
          t.frame.key ? "key" : "delta",
          t.ptsUs,
          t.durUs,
          idx === 0 ? videoMeta : undefined
        );
      }

      if (hasAudio) {
        const durUs = Math.round((1024 * 1e6) / audioData.sampleRate);
        const audioMeta = {
          decoderConfig: {
            codec: "mp4a.40.2",
            description: audioData.asc,
          },
        };
        for (let idx = 0; idx < audioData.frames.length; idx++) {
          muxer.addAudioChunkRaw(
            audioData.frames[idx],
            "key",
            Math.round((idx * 1024 * 1e6) / audioData.sampleRate),
            durUs,
            idx === 0 ? audioMeta : undefined
          );
        }
      }

      muxer.finalize();
      const dayDir = path.join(OUT_DIR, stamp.dateDir);
      fs.mkdirSync(dayDir, { recursive: true });
      let outPath;
      try {
        outPath = claimSegmentFile(dayDir, stamp, camId, Buffer.from(target.buffer));
      } catch (e) {
        console.log(`[mux:${camId}] gagal menulis segmen: ${e.message}`);
        return null;
      }
      try {
        fs.writeFileSync(
          metaPathFor(outPath),
          JSON.stringify({ camId, createdAt: new Date().toISOString() })
        );
      } catch (_) {}
      muxedSegments++;
      const sizeMb = (target.buffer.byteLength / 1024 / 1024).toFixed(2);
      const audioDur = hasAudio
        ? (audioData.frames.length * 1024) / audioData.sampleRate
        : 0;
      console.log(
        `[remux:${camId}] ${outPath} (${sizeMb} MB, frames=${timing.length}, videoDur=${videoDurationSec.toFixed(3)}s, audioFrames=${hasAudio ? audioData.frames.length : 0}, audioDur=${audioDur.toFixed(3)}s, audioOffset=${offsetSec.toFixed(3)}s)`
      );
      if (!isTest) cleanupOldSegments(OUT_DIR, maxSegments);
      queueUpload(outPath, camId);
      return outPath;
    } catch (e) {
      console.log(`[mux:${camId}] mux error: ${e.message}`);
      return null;
    }
  }

  function flushSegment() {
    if (frames.length === 0) {
      frames = [];
      audioChunks = [];
      audioSamples = 0;
      audioAnchor = Infinity;
      segmentStartStamp = null;
      lastFrameRtpTs = null;
      elapsedTicks = 0;
      return;
    }
    const segFrames = frames;
    frames = [];
    const segChunks = audioChunks;
    audioChunks = [];
    audioSamples = 0;
    const segAudioAnchor = audioAnchor;
    audioAnchor = Infinity;
    const stamp = segmentStartStamp || segmentStamp();
    segmentStartStamp = null;
    lastFrameRtpTs = null;
    elapsedTicks = 0;
    const pcm = segChunks.length ? Buffer.concat(segChunks) : null;
    muxSegment(segFrames, pcm, segAudioAnchor, stamp);
  }

  return {
    setSsrcs(videoSsrc, audioSsrc) {
      if (videoSsrc !== undefined && videoSsrc !== null) {
        const v = Number(videoSsrc) >>> 0;
        if (vSsrc !== v) console.log(`[hook:${camId}] video SSRC = ${v}`);
        vSsrc = v;
      }
      if (audioSsrc !== undefined && audioSsrc !== null) {
        const a = Number(audioSsrc) >>> 0;
        if (aSsrc !== a) console.log(`[hook:${camId}] audio SSRC = ${a}`);
        aSsrc = a;
      }
    },
    pushPacket(buf, arrival) {
      const rtp = parseRtpPacket(buf);
      if (!rtp) return;
      const at = typeof arrival === "number" ? arrival : Date.now();
      let isVideo = false, isAudio = false;
      if (vSsrc !== null && rtp.ssrc === vSsrc) isVideo = true;
      else if (aSsrc !== null && rtp.ssrc === aSsrc) isAudio = true;
      else if (vSsrc === null && aSsrc === null) {
        if (rtp.ssrc === 0) isVideo = true;
        else if (rtp.ssrc === 1) isAudio = true;
      }
      if (isVideo) handleVideoPacket(rtp, at);
      else if (isAudio) handleAudioPacket(rtp, at);
    },
    getStats: () => ({
      packets, videoPackets, audioPackets, bytes: bytesReceived,
      frames: frames.length, droppedFrames, lostVideoPackets, lostAudioPackets,
      audioSamples, muxedSegments,
    }),
    closeAndRemux() {
      finishFrame();
      flushSegment();
    },
    onStreamStall() {
      // Keep the current segment buffer across page reload/reconnect so the
      // segment still reaches its full length instead of emitting a tiny file.
      curFrame = null;
      fu = null;
      pendingParams = [];
      needKey = true;
      videoSeq = null;
      audioSeq = null;
      resyncNextFrame = true;
      resyncAudio = true;
    },
    addGapMs(gapMs = 0) {
      stallGapsMs += Math.max(0, Number(gapMs) || 0);
    },
  };
}

// ---------- Main ----------

(async () => {
  console.log(`[init] launching Chrome (headless=${useHeadless}, mode=${isTest ? `test ${durationSec}s` : "loop 24x7"})`);
  const browser = await puppeteer.launch({
    executablePath: CHROME_PATH,
    userDataDir: PROFILE_DIR,
    headless: useHeadless ? "new" : false,
    defaultViewport: { width: 1280, height: 800, deviceScaleFactor: 2 },
    args: [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--autoplay-policy=no-user-gesture-required",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
    ],
  });

  const page = (await browser.pages())[0] || (await browser.newPage());
  const recorders = new Map();
  let timerStarted = false;
  let stopping = false;
  let lastRtpAt = Date.now();
  let lastReloadAt = Date.now();
  let lastReloadDoneAt = 0;
  let stallStartedAt = null;
  let reconnectTimer = null;
  let reloading = false;
  let authRequired = false;
  let authChecking = false;
  let qrReloading = false;
  let lastQrKey = null;
  let lastQrSentAt = 0;
  let lastQrAttemptAt = 0;
  let lastQrReloadAt = Date.now();
  let lastKeepAliveLogAt = 0;

  function setAuthRequired(v) {
    if (authRequired === v) return;
    authRequired = v;
    console.log(v ? "[auth] butuh login QR (session logout)" : "[auth] session aktif");
    if (process.send) {
      try {
        process.send({ type: v ? "auth_required" : "auth_ok", data: { camId: CAM_LABEL } });
      } catch (_) {}
    }
  }

  function getRecorderStats() {
    const out = [];
    for (const [camId, rec] of recorders.entries()) {
      const s = rec.getStats();
      out.push({
        camId,
        ...s,
        rawMb: Number((s.bytes / 1024 / 1024).toFixed(2)),
      });
    }
    return out;
  }

  function buildStatus() {
    return {
      camId: CAM_LABEL,
      pid: process.pid,
      authRequired,
      timerStarted,
      pendingUploads: pendingUploads.size,
      lastUpload: lastUploadResult,
      recorders: getRecorderStats(),
      lastRtpAt,
    };
  }

  function flushAndClearRecorders(reason) {
    stallStartedAt = null;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    for (const [camId, rec] of [...recorders.entries()]) {
      try {
        const s = rec.getStats();
        console.log(`[${reason}:${camId}] flushing partial segment (packets=${s.packets}, frames=${s.frames})`);
        rec.closeAndRemux();
      } catch (e) {
        console.log(`[${reason}:${camId}] flush error: ${e.message}`);
      }
      recorders.delete(camId);
    }
  }

  async function sendQrToTelegram(chatIdOverride) {
    if (!ENABLE_QR) return { ok: false, error: "QR Telegram nonaktif" };
    const chatId = chatIdOverride || telegram.primaryChatId();
    if (!telegram.getToken() || !chatId) {
      return { ok: false, error: "TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID belum diset" };
    }
    let buf = null;
    try {
      const el = await page.$('img[class*="qrCodeLogin_img"], img[src^="data:image/png;base64"]');
      if (el) buf = Buffer.from(await el.screenshot({ type: "png" }));
    } catch (_) {}
    if (!buf) {
      try {
        buf = Buffer.from(await page.screenshot({ type: "png" }));
      } catch (e) {
        return { ok: false, error: e.message };
      }
    }
    const caption =
      `🔐 QR Login Bardi (${CAM_LABEL})\n` +
      `Scan pakai aplikasi Bardi Smart Home. QR akan dikirim ulang otomatis kalau kedaluwarsa.`;
    return telegram.sendPhoto(chatId, buf, caption);
  }

  async function reloadPage(reason) {
    if (reloading || qrReloading || stopping) return;
    const wasQr = qrReloading;
    if (wasQr) qrReloading = true;
    else reloading = true;
    lastReloadAt = Date.now();
    lastRtpAt = Date.now();
    try {
      console.log(`[reload] ${reason}`);
      await page.reload({ waitUntil: "domcontentloaded", timeout: 60000 });
    } catch (e) {
      console.log(`[reload] error: ${e.message}`);
    } finally {
      lastReloadDoneAt = Date.now();
      reloading = false;
      if (!wasQr) qrReloading = false;
    }
  }

  // Tandai stall (sekali per gap): buffer segmen dipertahankan, decoder akan
  // resync di keyframe pertama saat RTP kembali.
  function markStall() {
    if (!timerStarted) return;
    if (stallStartedAt === null) stallStartedAt = lastRtpAt;
    for (const [camId, rec] of recorders.entries()) {
      try {
        rec.onStreamStall();
      } catch (e) {
        console.log(`[retry:${camId}] stall reset error: ${e.message}`);
      }
    }
  }

  function finishStallGap() {
    const wasStarted = timerStarted;
    if (!wasStarted || stallStartedAt === null) return;
    const gapMs = Math.max(0, Date.now() - stallStartedAt);
    stallStartedAt = null;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (!recorders.size) return;
    for (const [camId, rec] of recorders.entries()) {
      try {
        rec.addGapMs(gapMs);
      } catch (_) {}
    }
    console.log(`[resume] RTP kembali setelah gap ${(gapMs / 1000).toFixed(1)}s`);
  }

  function scheduleReconnect(reason) {
    if (stopping || authRequired) return;
    markStall();
    if (reconnectTimer) return;
    const schedule = (delayMs) => {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (stopping || authRequired) return;
        if (reloading || qrReloading) {
          schedule(2000);
          return;
        }
        const now = Date.now();
        // Kalau RTP sudah masuk lagi, tidak perlu reload.
        if (timerStarted && now - lastRtpAt < 2000) {
          console.log(`[reconnect] RTP sudah aktif lagi, batal reload (${reason})`);
          return;
        }
        // Beri halaman hasil reload sebelumnya waktu untuk connect dulu;
        // jangan reload beruntun sebelum percobaan sebelumnya selesai.
        const waitLeft = lastReloadDoneAt
          ? RECONNECT_GRACE_MS - (now - lastReloadDoneAt)
          : 0;
        if (waitLeft > 0) {
          schedule(waitLeft);
          return;
        }
        console.log(`[reconnect] ${reason}`);
        reloadPage(`reconnect: ${reason}`);
      }, delayMs);
      reconnectTimer.unref?.();
    };
    const sinceDone = lastReloadDoneAt ? Date.now() - lastReloadDoneAt : Infinity;
    const minGap = Math.max(0, 5000 - sinceDone);
    schedule(Math.max(RECONNECT_DEBOUNCE_MS, minGap));
  }

  async function checkAuth(forceQr = false, chatIdOverride = null) {
    if (stopping || qrReloading || authChecking) return false;
    authChecking = true;
    try {
      let st;
      try {
        st = await page.evaluate(() => {
          const qr = document.querySelector('img[class*="qrCodeLogin_img"], img[src^="data:image/png;base64"]');
          const fail = document.querySelector('[class*="failureTip"]');
          const path = location.pathname || "";
          const bodyText = document.body ? document.body.innerText.slice(0, 500) : "";
          return {
            path,
            hasQr: Boolean(qr),
            qrSrc: qr ? qr.src : null,
            failure: fail ? (fail.innerText || "").trim() : "",
            loginPage: path.includes("/login") || bodyText.includes("Welcome To BARDI IPC Web Portal"),
          };
        });
      } catch (_) {
        return false;
      }
      const onLogin = st.loginPage || st.hasQr;
      const now = Date.now();

      if (onLogin) {
        if (!authRequired) {
          setAuthRequired(true);
          flushAndClearRecorders("auth-lost");
        }
        if (forceQr && st.hasQr) {
          if (now - lastQrAttemptAt > 5000) {
            lastQrAttemptAt = now;
            const res = await sendQrToTelegram(chatIdOverride);
            if (res.ok) {
              lastQrKey = st.qrSrc;
              lastQrSentAt = now;
              console.log(`[auth] QR login dikirim ulang ke Telegram (${CAM_LABEL})`);
            } else {
              console.log(`[auth] gagal kirim QR: ${res.error}`);
            }
          }
          return true;
        }
        if (!st.hasQr) {
          if (now - lastQrReloadAt > 15000) {
            lastQrReloadAt = now;
            await reloadPage("login page QR belum muncul");
          }
          return true;
        }
        if (st.failure) {
          if (now - lastQrReloadAt > 15000) {
            console.log("[auth] QR expired, refresh halaman login...");
            lastQrReloadAt = now;
            lastQrAttemptAt = 0;
            lastQrKey = null;
            await reloadPage("QR expired");
          }
          return true;
        }
        const keyChanged = st.qrSrc !== lastQrKey;
        const shouldRotate = now - lastQrReloadAt >= QR_ROTATE_MS && now - lastQrSentAt >= QR_ROTATE_MS;
        if (shouldRotate && !keyChanged) {
          lastQrReloadAt = now;
          lastQrAttemptAt = 0;
          lastQrKey = null;
          await reloadPage("rotasi QR login");
          return true;
        }
        if (keyChanged && now - lastQrAttemptAt > 15000) {
          lastQrAttemptAt = now;
          const res = await sendQrToTelegram(chatIdOverride);
          if (res.ok) {
            lastQrKey = st.qrSrc;
            lastQrSentAt = now;
            console.log(`[auth] QR login dikirim ke Telegram (${CAM_LABEL})`);
          } else {
            console.log(`[auth] gagal kirim QR: ${res.error}`);
          }
        }
        return true;
      }

      // Logged in
      if (authRequired) {
        console.log("[auth] login Bardi berhasil, session aktif kembali");
        const chatId = telegram.primaryChatId();
        if (chatId) {
          telegram
            .sendMessage(chatId, `✅ Login Bardi berhasil (${CAM_LABEL}). Session aktif kembali.`)
            .catch(() => {});
        }
        lastRtpAt = Date.now();
        lastReloadAt = Date.now();
      }
      setAuthRequired(false);
      lastQrKey = null;
      lastQrSentAt = 0;
      if (forceQr && chatIdOverride) {
        await telegram.sendMessage(chatIdOverride, `✅ Session Bardi (${CAM_LABEL}) aktif, tidak perlu scan QR.`);
      }
      return false;
    } finally {
      authChecking = false;
    }
  }

  async function finishAndExit(reason) {
    if (stopping) return;
    stopping = true;
    console.log(`[stop] ${reason}`);
    await browser.close().catch(() => {});
    for (const [camId, rec] of recorders.entries()) {
      const s = rec.getStats();
      console.log(`[stats:${camId}] packets=${s.packets} video=${s.videoPackets} audio=${s.audioPackets} frames=${s.frames} droppedFrames=${s.droppedFrames} lostVideo=${s.lostVideoPackets} lostAudio=${s.lostAudioPackets} raw=${(s.bytes / 1024 / 1024).toFixed(2)} MB`);
      rec.closeAndRemux();
    }
    recorders.clear();
    await waitPendingUploads();
    process.exit(0);
  }

  await page.exposeFunction("__bardiSetSsrc", (camId, videoSsrc, audioSsrc) => {
    if (!recorders.has(camId)) recorders.set(camId, createCamRecorder(camId));
    recorders.get(camId).setSsrcs(videoSsrc, audioSsrc);
  });

  await page.exposeFunction("__bardiStreamLost", (reason) => {
    if (stopping || authRequired) return;
    if (!timerStarted && recorders.size === 0) return;
    console.log(`[stream] ${reason}`);
    scheduleReconnect(reason);
  });

  await page.exposeFunction("__bardiPushRtpBatch", (camId, items) => {
    if (stopping) return;
    if (stallStartedAt !== null) finishStallGap();
    lastRtpAt = Date.now();
    if (!recorders.has(camId)) recorders.set(camId, createCamRecorder(camId));
    const rec = recorders.get(camId);
    for (const item of items) {
      if (Array.isArray(item)) {
        rec.pushPacket(Buffer.from(item[0], "base64"), item[1]);
      } else {
        rec.pushPacket(Buffer.from(item, "base64"), Date.now());
      }
    }
    if (!timerStarted) {
      timerStarted = true;
      console.log(`[hook] receiving 2K HEVC RTP stream! (${durationSec > 0 ? `timer ${durationSec}s` : "loop 24x7"})`);
      if (durationSec > 0) {
        setTimeout(() => finishAndExit(`reached ${durationSec}s test limit`), durationSec * 1000);
      }
    }
  });

  await page.exposeFunction("__bardiLog", (msg) => {
    console.log(`[page] ${msg}`);
  });

  await page.evaluateOnNewDocument((opts) => {
    function bufToB64(u8) {
      let bin = "";
      for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
      return btoa(bin);
    }

    // 1. Patch MQTT offer stream_type: 1 (SD) -> 0 (HD / mainStream)
    const origSend = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
      try {
        if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
          const u8 = new Uint8Array(data.buffer || data, data.byteOffset || 0, data.byteLength);
          const str = new TextDecoder("latin1").decode(u8);
          if (str.includes('"type":"offer"') && str.includes('"stream_type":1')) {
            const patched = str.replace('"stream_type":1', '"stream_type":0');
            if (patched.length === str.length) {
              const out = new Uint8Array(patched.length);
              for (let i = 0; i < patched.length; i++) out[i] = patched.charCodeAt(i);
              window.__bardiLog("Patched MQTT offer: stream_type 1 -> 0 (HD HEVC)");
              return origSend.call(this, out);
            }
          }
        }
      } catch (_) {}
      return origSend.apply(this, arguments);
    };

    // 2. Patch /api/jarvis/config so player selects 2560x1440 HEVC (fmp4Stream DataChannel)
    const origFetch = window.fetch;
    window.fetch = async function (...fArgs) {
      const res = await origFetch.apply(this, fArgs);
      try {
        const url = typeof fArgs[0] === "string" ? fArgs[0] : (fArgs[0] && fArgs[0].url) || "";
        if (url.includes("/api/jarvis/config")) {
          const json = await res.clone().json();
          const target = json.data || json.result || json;
          if (target && target.skill) {
            const skill = JSON.parse(target.skill);
            if (Array.isArray(skill.videos) && skill.videos.length > 0) {
              const hd = skill.videos.reduce((best, v) =>
                (v.width * v.height > best.width * best.height ? v : best), skill.videos[0]);
              skill.videos = [
                { ...hd, streamType: 2 },
                { ...hd, streamType: 4 },
              ];
              target.skill = JSON.stringify(skill);
              if ("videoClarity" in target) target.videoClarity = hd.streamType;
              if ("vedioClarity" in target) target.vedioClarity = hd.streamType;
              window.__bardiLog(`Forced HD config: ${hd.width}x${hd.height} codecType=${hd.codecType}`);
            }
          }
          return new Response(JSON.stringify(json), {
            status: res.status,
            statusText: res.statusText,
            headers: res.headers,
          });
        }
      } catch (_) {}
      return res;
    };

    // 3. Hook DataChannel fmp4Stream and capture raw RTP-over-DataChannel packets.
    const OrigPC = window.RTCPeerConnection;
    let pcCounter = opts.camIdOffset || 0;
    window.__bardiPcs = [];
    window.RTCPeerConnection = function (...pcArgs) {
      const pc = new OrigPC(...pcArgs);
      const camId = `cam${pcCounter++}`;
      window.__bardiLog(`RTCPeerConnection created (${camId})`);
      const pcRec = { camId, pc, dcs: [] };
      window.__bardiPcs.push(pcRec);

      const origCreateDC = pc.createDataChannel.bind(pc);
      pc.createDataChannel = function (label, dcOpts) {
        const labelStr = String(label).toLowerCase();
        let optsToUse = dcOpts;
        if (labelStr.includes("fmp4")) {
          // Force reliable ordered channel (original maxRetransmits:5 can lose
          // packets under bursty 2K keyframes and corrupt the HEVC stream).
          optsToUse = Object.assign({}, dcOpts || {}, { ordered: true });
          delete optsToUse.maxRetransmits;
          delete optsToUse.maxPacketLifeTime;
          window.__bardiLog(`${camId} DataChannel ${label} reliable order`);
        }
        const dc = origCreateDC(label, optsToUse);
        pcRec.dcs.push(dc);
        window.__bardiLog(`${camId} DataChannel: ${label}`);
        if (labelStr.includes("fmp4")) {
          const origAdd = dc.addEventListener.bind(dc);
          // Filter binary RTP away from the app's 2K HEVC WASM decoder.
          // Control text messages (codec/recv) still reach the app.
          try {
            const wrapListener = (listener) => function (ev) {
              if (typeof ev.data === "string") return listener.call(dc, ev);
            };
            dc.addEventListener = function (type, listener, options) {
              if (type === "message" && typeof listener === "function") {
                window.__bardiLog(`${camId} filtered app binary listener`);
                return origAdd(type, wrapListener(listener), options);
              }
              return origAdd(type, listener, options);
            };
            Object.defineProperty(dc, "onmessage", {
              configurable: true,
              get() { return null; },
              set(fn) {
                if (typeof fn === "function") {
                  window.__bardiLog(`${camId} filtered app onmessage`);
                  origAdd("message", wrapListener(fn));
                }
              },
            });
          } catch (_) {}

          let batch = [];
          setInterval(() => {
            if (batch.length > 0) {
              const toSend = batch;
              batch = [];
              window.__bardiPushRtpBatch(camId, toSend);
            }
          }, 200);

          origAdd("message", (ev) => {
            if (typeof ev.data === "string") {
              try {
                const j = JSON.parse(ev.data);
                if (j.type === "recv" && j.msg) {
                  const info = JSON.parse(j.msg);
                  const v = info.video && info.video.ssrc;
                  const a = info.audio && info.audio.ssrc;
                  if (v !== undefined || a !== undefined) {
                    window.__bardiSetSsrc(camId, v, a);
                  }
                }
              } catch (_) {}
              return;
            }
            if (ev.data instanceof ArrayBuffer && ev.data.byteLength > 12) {
              batch.push([bufToB64(new Uint8Array(ev.data)), Date.now()]);
            }
          });
          origAdd("close", () => {
            window.__bardiLog(`${camId} DataChannel ${label} closed`);
            try { if (window.__bardiStreamLost) window.__bardiStreamLost(`${camId} DataChannel ${label} closed`); } catch (_) {}
          });
          origAdd("error", () => window.__bardiLog(`${camId} DataChannel ${label} error`));
        }
        return dc;
      };

      pc.addEventListener("connectionstatechange", () => {
        const st = pc.connectionState;
        window.__bardiLog(`${camId} PC state: ${st}`);
        if (st === "failed" || st === "disconnected" || st === "closed") {
          try { if (window.__bardiStreamLost) window.__bardiStreamLost(`${camId} PC state: ${st}`); } catch (_) {}
        }
      });
      return pc;
    };
    window.RTCPeerConnection.prototype = OrigPC.prototype;

    // 4. Auto-expand "All Devices" and click leaf camera nodes ONE AT A TIME.
    const expandedFolders = new WeakSet();
    const clickedDevices = new WeakSet();
    const uiInterval = setInterval(() => {
      const closedSwitchers = Array.from(document.querySelectorAll(".ant-tree-switcher_close"));
      for (const sw of closedSwitchers) {
        const parentText = (sw.parentElement && sw.parentElement.innerText || "").trim();
        if (!expandedFolders.has(sw) && parentText.includes("All Devices")) {
          expandedFolders.add(sw);
          window.__bardiLog(`Expanding folder: ${parentText}`);
          sw.click();
          return;
        }
      }
      const leafNodes = Array.from(document.querySelectorAll('.ant-tree-node-content-wrapper-normal [class*="deviceItem_box"]'));
      if (leafNodes.length === 0) return;

      if (opts.camIndex !== null && opts.camIndex !== undefined) {
        const target = leafNodes[opts.camIndex];
        if (target && !clickedDevices.has(target)) {
          clickedDevices.add(target);
          window.__bardiLog(`Clicking camera: ${(target.innerText || "").trim()}`);
          target.click();
        }
        if (target) clearInterval(uiInterval);
        return;
      }

      const clickedCount = leafNodes.filter((n) => clickedDevices.has(n)).length;
      if (clickedCount === leafNodes.length) {
        clearInterval(uiInterval);
        return;
      }

      if (clickedCount > 0) {
        const prevRec = (window.__bardiPcs || [])[clickedCount - 1];
        const prevOpen = prevRec && prevRec.dcs.some((dc) => dc.readyState === "open");
        if (!prevOpen) return;
      }

      const nextNode = leafNodes.find((n) => !clickedDevices.has(n));
      if (nextNode) {
        clickedDevices.add(nextNode);
        window.__bardiLog(`Clicking camera: ${(nextNode.innerText || "").trim()}`);
        nextNode.click();
      }
    }, 2000);
  }, {
    camIndex: Number.isFinite(CAM_INDEX) ? CAM_INDEX : null,
    camIdOffset: CAM_ID_OFFSET,
  });

  if (process.send) {
    process.on("message", async (msg) => {
      if (!msg || typeof msg !== "object") return;
      const reply = (data) => {
        try {
          process.send({ type: "reply", reqId: msg.reqId, data });
        } catch (_) {}
      };
      if (msg.type === "status") {
        reply(buildStatus());
      } else if (msg.type === "send_qr") {
        const chatId = msg.chatId || telegram.primaryChatId();
        const stillLogin = await checkAuth(true, chatId);
        if (!stillLogin) reply({ sent: false, loggedIn: true });
        else reply({ sent: true });
      }
    });
  }

  process.on("SIGINT", () => finishAndExit("SIGINT"));
  process.on("SIGTERM", () => finishAndExit("SIGTERM"));

  console.log(`[nav] opening ${URL}`);
  await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 60000 });
  lastReloadAt = Date.now();
  lastReloadDoneAt = Date.now();
  lastRtpAt = Date.now();
  lastQrReloadAt = Date.now();

  // Auth monitor: kalau session logout / halaman login muncul, kirim QR ke Telegram.
  const authTimer = setInterval(() => {
    checkAuth().catch((e) => {
      if (!stopping) console.log(`[auth] check error: ${e.message}`);
    });
  }, QR_CHECK_MS);
  authTimer.unref?.();
  setTimeout(() => {
    checkAuth().catch(() => {});
  }, 2000).unref?.();

  // Keep-alive session: sentuh endpoint portal secara berkala pakai cookie profile.
  if (ENABLE_KEEPALIVE) {
    const keepAliveTimer = setInterval(async () => {
      if (stopping || authRequired || reloading || qrReloading || authChecking) return;
      try {
        const r = await page.evaluate(async () => {
          const out = {};
          try {
            const a = await fetch("/api/common/user/info", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: "{}",
              credentials: "include",
              cache: "no-store",
            });
            out.api = a.status;
          } catch (e) {
            out.api = String(e.message || e);
          }
          try {
            const b = await fetch("/playback", {
              method: "GET",
              credentials: "include",
              cache: "no-store",
            });
            out.page = b.status;
          } catch (e) {
            out.page = String(e.message || e);
          }
          return out;
        });
        const now = Date.now();
        if (r.api !== 200 || r.page !== 200) {
          console.log(`[keepalive] warning: api=${r.api} page=${r.page}`);
        } else if (now - lastKeepAliveLogAt > 3600000) {
          lastKeepAliveLogAt = now;
          const ck = (await page.cookies()).find((c) => c.name === "s-sid");
          console.log(
            `[keepalive] session OK (s-sid expires ${ck && ck.expires > 0 ? new Date(ck.expires * 1000).toISOString() : "n/a"})`
          );
        }
      } catch (e) {
        if (!stopping && !authRequired) console.log(`[keepalive] error: ${e.message}`);
      }
    }, KEEPALIVE_MS);
    keepAliveTimer.unref?.();
  }

  // Watchdog fallback: reload kalau tidak ada RTP selama RTP_WATCHDOG_MS.
  // Event stream lost (DataChannel closed / PC failed) sudah menangani reconnect
  // lebih cepat; watchdog cuma jaring pengaman. Buffer segmen dipertahankan
  // supaya segmen tetap genap 5 menit dan tidak menghasilkan file kecil.
  const watchdog = setInterval(async () => {
    if (stopping || reloading || qrReloading || authRequired) return;
    const now = Date.now();
    if (timerStarted) {
      if (durationSec > 0) return;
      if (now - lastRtpAt < RTP_WATCHDOG_MS) return;
    } else if (now - lastReloadAt < RTP_WATCHDOG_MS) {
      return;
    }
    // Beri waktu halaman selesai reload/connecting sebelum watchdog reload lagi.
    if (lastReloadDoneAt && now - lastReloadDoneAt < RECONNECT_GRACE_MS) return;
    const quietSec = Math.round((now - (timerStarted ? lastRtpAt : lastReloadAt)) / 1000);
    if (timerStarted) {
      markStall();
      for (const [camId] of recorders.entries()) {
        console.log(`[retry:${camId}] stream stall ${quietSec}s: lanjutkan segmen setelah reconnect`);
      }
    }
    await reloadPage(`no RTP for ${quietSec}s`);
  }, 2000);
  watchdog.unref?.();
})();
