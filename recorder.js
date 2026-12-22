const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const puppeteer = require("puppeteer-core");

const URL = "https://ipc.bardi.co.id/playback";
const CHROME_PATH = "/usr/bin/google-chrome";
const PROFILE_DIR = path.join(__dirname, ".chrome-profile");
const OUT_DIR = path.join(__dirname, "recordings");

const args = process.argv.slice(2);
const isTest = args.includes("--test");
const useHeadless = args.includes("--headless");
const durationArgIdx = args.indexOf("--duration");
const durationSec = durationArgIdx !== -1 ? parseInt(args[durationArgIdx + 1], 10) : (isTest ? 60 : 0);
const segmentSec = 300; // 5 minutes per segment in loop mode
const maxSegments = 288; // 24h * 12

fs.mkdirSync(PROFILE_DIR, { recursive: true });
fs.mkdirSync(OUT_DIR, { recursive: true });

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
}

function cleanupOldSegments(dir, keepCount) {
  const files = fs.readdirSync(dir)
    .filter((f) => f.endsWith(".mp4") || f.endsWith(".hevc"))
    .map((f) => ({ name: f, mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => a.mtime - b.mtime);

  while (files.length > keepCount) {
    const oldest = files.shift();
    try {
      fs.unlinkSync(path.join(dir, oldest.name));
      console.log(`[loop] deleted old segment: ${oldest.name}`);
    } catch (_) {}
  }
}

// Parse RTP packets containing H.265/HEVC (RFC 7798) into Annex-B elementary stream
function createHevcRtpDepacketizer(onNalu) {
  let fuBuf = [];
  let fuActive = false;

  return function pushRtp(pkt) {
    if (!pkt || pkt.length < 12) return;
    const version = (pkt[0] >> 6) & 0x03;
    if (version !== 2) return;

    const hasPadding = (pkt[0] >> 5) & 0x01;
    const hasExtension = (pkt[0] >> 4) & 0x01;
    const csrcCount = pkt[0] & 0x0f;
    let offset = 12 + csrcCount * 4;
    if (offset >= pkt.length) return;

    if (hasExtension) {
      if (offset + 4 > pkt.length) return;
      const extLen = pkt.readUInt16BE(offset + 2) * 4;
      offset += 4 + extLen;
    }
    let end = pkt.length;
    if (hasPadding && end > offset) {
      const padLen = pkt[end - 1];
      end -= padLen;
    }
    if (end <= offset + 2) return;

    const payload = pkt.subarray(offset, end);
    const naluType = (payload[0] >> 1) & 0x3f;

    // Single NAL unit (0..47)
    if (naluType <= 47) {
      fuActive = false;
      fuBuf = [];
      onNalu(Buffer.concat([Buffer.from([0, 0, 0, 1]), payload]));
      return;
    }

    // AP (Aggregation Packet, 48)
    if (naluType === 48) {
      let p = 2;
      while (p + 2 <= payload.length) {
        const len = payload.readUInt16BE(p);
        p += 2;
        if (len > 0 && p + len <= payload.length) {
          onNalu(Buffer.concat([Buffer.from([0, 0, 0, 1]), payload.subarray(p, p + len)]));
        }
        p += len;
      }
      return;
    }

    // FU (Fragmentation Unit, 49)
    if (naluType === 49 && payload.length >= 3) {
      const fuHeader = payload[2];
      const startBit = (fuHeader & 0x80) !== 0;
      const endBit = (fuHeader & 0x40) !== 0;
      const fuType = fuHeader & 0x3f;
      const fragData = payload.subarray(3);

      if (startBit) {
        const h0 = (payload[0] & 0x81) | (fuType << 1);
        const h1 = payload[1];
        fuBuf = [Buffer.from([0, 0, 0, 1, h0, h1]), fragData];
        fuActive = true;
      } else if (fuActive) {
        fuBuf.push(fragData);
      }

      if (endBit && fuActive) {
        onNalu(Buffer.concat(fuBuf));
        fuBuf = [];
        fuActive = false;
      }
    }
  };
}

function createCamRecorder(camId) {
  let stream = null;
  let currentPath = null;
  let openedAt = 0;
  let bytes = 0;
  let packets = 0;
  let vSsrc = 0;
  let savedParams = { vps: null, sps: null, pps: null };
  const rawFiles = [];

  function openNew() {
    if (stream) {
      stream.end();
      rawFiles.push(currentPath);
    }
    const name = `bardi_${camId}_2k_${timestamp()}.hevc`;
    currentPath = path.join(OUT_DIR, name);
    stream = fs.createWriteStream(currentPath);
    openedAt = Date.now();
    console.log(`[rec:${camId}] recording 2K HEVC -> ${currentPath}`);
    if (savedParams.vps) stream.write(savedParams.vps);
    if (savedParams.sps) stream.write(savedParams.sps);
    if (savedParams.pps) stream.write(savedParams.pps);
    if (!isTest) cleanupOldSegments(OUT_DIR, maxSegments);
  }

  const depack = createHevcRtpDepacketizer((nalu) => {
    if (!stream) openNew();
    const type = (nalu[4] >> 1) & 0x3f;
    if (type === 32) savedParams.vps = nalu;
    else if (type === 33) savedParams.sps = nalu;
    else if (type === 34) savedParams.pps = nalu;

    if (!isTest && Date.now() - openedAt >= segmentSec * 1000 && (type === 32 || type === 19 || type === 20)) {
      openNew();
    }
    stream.write(nalu);
    bytes += nalu.length;
  });

  return {
    setVideoSsrc(ssrc) {
      vSsrc = ssrc >>> 0;
      console.log(`[hook:${camId}] video SSRC = ${vSsrc}`);
    },
    pushPacket(buf) {
      if (buf.length < 12) return;
      const pktSsrc = buf.readUInt32BE(8) >>> 0;
      if (vSsrc && pktSsrc !== vSsrc) return;
      packets++;
      depack(buf);
    },
    getStats: () => ({ bytes, packets }),
    closeAndRemux() {
      if (stream) {
        stream.end();
        stream = null;
        if (currentPath) rawFiles.push(currentPath);
      }
      const jobs = rawFiles
        .filter((f) => fs.existsSync(f) && fs.statSync(f).size > 0)
        .map((hevcPath) => new Promise((resolve) => {
          const mp4Path = hevcPath.replace(/\.hevc$/, ".mp4");
          const ff = spawn("ffmpeg", [
            "-y",
            "-fflags", "+genpts",
            "-r", "15",
            "-i", hevcPath,
            "-c:v", "copy",
            "-tag:v", "hvc1",
            "-movflags", "+faststart",
            mp4Path,
          ], { stdio: "ignore" });
          ff.on("close", (code) => {
            if (code === 0) {
              try { fs.unlinkSync(hevcPath); } catch (_) {}
              console.log(`[remux:${camId}] ${mp4Path} (${(fs.statSync(mp4Path).size / 1024 / 1024).toFixed(2)} MB)`);
              resolve(mp4Path);
            } else {
              console.log(`[remux:${camId}] kept raw: ${hevcPath} (code=${code})`);
              resolve(hevcPath);
            }
          });
        }));
      return Promise.all(jobs);
    },
  };
}

(async () => {
  console.log(`[init] launching Chrome (headless=${useHeadless}, mode=${isTest ? `test ${durationSec}s` : "loop 24x7"})`);
  const browser = await puppeteer.launch({
    executablePath: CHROME_PATH,
    userDataDir: PROFILE_DIR,
    headless: useHeadless ? "new" : false,
    defaultViewport: { width: 1280, height: 800 },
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

  async function finishAndExit(reason) {
    if (stopping) return;
    stopping = true;
    console.log(`[stop] ${reason}`);
    await browser.close().catch(() => {});
    for (const [camId, rec] of recorders.entries()) {
      const s = rec.getStats();
      console.log(`[stats:${camId}] packets=${s.packets} raw=${(s.bytes / 1024 / 1024).toFixed(2)} MB`);
      await rec.closeAndRemux();
    }
    process.exit(0);
  }

  await page.exposeFunction("__bardiSetSsrc", (camId, ssrc) => {
    if (!recorders.has(camId)) recorders.set(camId, createCamRecorder(camId));
    recorders.get(camId).setVideoSsrc(Number(ssrc));
  });

  await page.exposeFunction("__bardiPushRtpBatch", (camId, b64List) => {
    if (stopping) return;
    if (!recorders.has(camId)) recorders.set(camId, createCamRecorder(camId));
    const rec = recorders.get(camId);
    for (const b64 of b64List) {
      rec.pushPacket(Buffer.from(b64, "base64"));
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

  await page.evaluateOnNewDocument(() => {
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

    // 3. Hook DataChannel fmp4Stream and capture raw RTP-over-DataChannel HEVC packets in batches
    const OrigPC = window.RTCPeerConnection;
    let pcCounter = 0;
    window.RTCPeerConnection = function (...pcArgs) {
      const pc = new OrigPC(...pcArgs);
      const camId = `cam${pcCounter++}`;
      window.__bardiLog(`RTCPeerConnection created (${camId})`);

      const origCreateDC = pc.createDataChannel.bind(pc);
      pc.createDataChannel = function (label, opts) {
        const dc = origCreateDC(label, opts);
        window.__bardiLog(`${camId} DataChannel: ${label}`);
        if (String(label).toLowerCase().includes("fmp4")) {
          let batch = [];
          setInterval(() => {
            if (batch.length > 0) {
              const toSend = batch;
              batch = [];
              window.__bardiPushRtpBatch(camId, toSend);
            }
          }, 200);

          dc.addEventListener("message", (ev) => {
            if (typeof ev.data === "string") {
              try {
                const j = JSON.parse(ev.data);
                if (j.type === "recv" && j.msg) {
                  const info = JSON.parse(j.msg);
                  if (info.video && info.video.ssrc) {
                    window.__bardiSetSsrc(camId, info.video.ssrc);
                  }
                }
              } catch (_) {}
              return;
            }
            if (ev.data instanceof ArrayBuffer && ev.data.byteLength > 12) {
              batch.push(bufToB64(new Uint8Array(ev.data)));
            }
          });
        }
        return dc;
      };

      pc.addEventListener("connectionstatechange", () => {
        window.__bardiLog(`${camId} PC state: ${pc.connectionState}`);
      });
      return pc;
    };
    window.RTCPeerConnection.prototype = OrigPC.prototype;

    // 4. Auto-expand "All Devices" and click leaf camera nodes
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
      if (leafNodes.length > 0) {
        for (const node of leafNodes) {
          if (!clickedDevices.has(node)) {
            clickedDevices.add(node);
            window.__bardiLog(`Clicking camera: ${(node.innerText || "").trim()}`);
            node.click();
          }
        }
        clearInterval(uiInterval);
      }
    }, 2000);
  });

  process.on("SIGINT", () => finishAndExit("SIGINT"));
  process.on("SIGTERM", () => finishAndExit("SIGTERM"));

  console.log(`[nav] opening ${URL}`);
  await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 60000 });
})();
