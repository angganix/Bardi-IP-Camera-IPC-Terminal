# Bardi IP Camera 2K HEVC Recorder — Notes

Catatan state teknis hasil forensik `https://ipc.bardi.co.id/playback` dan test perekaman 2K (`2560x1440` HEVC) via WebRTC DataChannel.

## 1. Status Saat Ini (Working)
- Script: `recorder.js` (Node.js + `puppeteer-core` + `mp4-muxer` + `ffmpeg`).
- Mode headless pakai profile tersimpan di `.chrome-profile/` (sudah login akun Bardi Smart Home).
- Satu proses recorder per kamera (`BARDI_CAM_INDEX`, `BARDI_CAM_ID_OFFSET`, `BARDI_PROFILE_DIR`) supaya offer MQTT tidak saling tabrak.
- Pipeline:
  - Paket RTP H.265 (RFC 7798) di-depacketize di Node.js; listener biner milik page diblokir agar decoder WASM 2K tidak bikin backpressure.
  - DataChannel `fmp4Stream` dipaksa **reliable ordered** (tanpa `maxRetransmits`) untuk mencegah packet loss saat burst keyframe.
  - Deteksi sequence gap / FU putus: frame rusak dibuang dan tunggu keyframe berikutnya.
  - Remux MP4 langsung via `mp4-muxer` (tanpa re-encode video) memakai timestamp RTP asli (`90 kHz`), jadi durasi & gerakan sesuai stream.
  - Audio RTP SSRC 1 (`PCM signed 16-bit little-endian`, 8 kHz mono) di-encode AAC-LC 16 kHz mono 48 kbps, lalu di-mux sinkron dengan video (anchor arrival + trim ke timeline video).
  - Rotasi segmen 5 menit di mode loop + auto-cleanup 288 file (24 jam).
  - Watchdog reload 18 detik: saat startup MQTT flaky maupun saat stream aktif macet (mode loop).
- Hasil test 5 menit paralel (`Pos Depan` & `Pos Belakang`, 23 Des 2026):
  - `recordings/bardi_cam0_2k_2026-12-23T09-13-35.mp4`: 28 MB, HEVC `hvc1` 2560x1440, 5671 frame, 287.45 dtk, audio AAC 16 kHz mono; decode video+audio bersih (`rc=0`, tanpa error codec).
  - `recordings/bardi_cam1_2k_2026-12-23T09-13-29.mp4`: 33 MB, HEVC `hvc1` 2560x1440, 5870 frame, 299.32 dtk, audio AAC 16 kHz mono; decode video+audio bersih (`rc=0`, tanpa error codec).
  - Log: `lostVideo=0`, `lostAudio=0`, `droppedFrames=0`; audio terdeteksi (mean sekitar -32 s/d -35 dB).
- Catatan: error `non monotonically increasing dts to muxer` saat decode ke `-f null -` berasal dari timebase muxer null ffmpeg, bukan error codec. Uji validasi pakai `-map 0:v:0 -f rawvideo -pix_fmt gray -y /dev/null`.

## 2. Temuan Forensik (`ipc.bardi.co.id/playback`)
- Stack web: Next.js SPA (`appId: security-wisdom`, region `us`).
- MQTT signaling: `wss://web_<msid>:<token>@m1.tuyaus.com:443/mqtt`
  - Subscribe: `/av/u/<msid>`
  - Publish: `/av/moto/<moto_id>/u/<devId>` (QoS 1, protocol `302` offer / `312` cmd)
- Endpoint Tuya Cloud OpenAPI (berbayar) ketolak dengan `28841002: IoT Core service subscription has expired.` — makanya jalur web portal dipakai.
- Profil stream dari `/api/jarvis/config` (`skill.videos`):
  - **HD (`streamType: 2`)**: `2560x1440`, `codecType: 4` (**HEVC/H.265** via WebRTC DataChannel `fmp4Stream`, `sampleRate: 90000`)
  - **SD (`streamType: 4`)**: `640x360`, `codecType: 2` (**H.264** via RTP track standar)
  - Audio: `codecType: 101`, `8000 Hz`, mono (16-bit)
- Cara paksa koneksi langsung ke HD 2K (`2560x1440` HEVC):
  1. Patch `window.fetch` pada `/api/jarvis/config`: clone profil `2560x1440` (`codecType: 4`) ke `streamType: 2` dan `streamType: 4` (karena `initDeviceType()` cek `streamType === currentStreamType && codecType === 4`, sementara default awal `substream = 4`).
  2. Patch `WebSocket.prototype.send`: ubah `"stream_type":1` → `"stream_type":0` pada MQTT offer `302` agar SDP offer & answer cocok (`ICE: connected`).
- Format isi DataChannel `fmp4Stream`:
  - Awal koneksi: JSON string `{"type":"recv","msg":"..."}` berisi info SSRC video/audio.
  - Selanjutnya: **paket RTP H.265 (RFC 7798)** biner mentah (Single NAL, AP type 48, FU type 49).
  - Audio: RTP SSRC 1, payload 640 byte = 320 sample PCM16LE 8 kHz mono per paket (40 ms).
  - Video: SSRC 0, clock 90 kHz, IDR tiap ~3 detik, payload HEVC difragmentasi FU.

## 3. Masalah Lama & Penyelesaiannya
1. **Video lag / looping / durasi salah (~106–111 dtk untuk rekaman 60 dtk)**
   - Penyebab: remux lama pakai `ffmpeg -r 15` statis; jumlah frame aktual tidak cocok dengan 15 fps.
   - Fix: mux MP4 dengan timestamp RTP asli (`mp4-muxer`), tanpa `-r 15`.
2. **Audio tidak ada / masuk ke depacketizer video**
   - Penyebab: SSRC video = 0 dianggap falsy sehingga paket audio SSRC 1 ikut terproses sebagai video.
   - Fix: routing SSRC video/audio eksplisit; audio PCM16LE → AAC 16 kHz mono; sinkron via anchor arrival dan trim/pad ke durasi video.
3. **Corrupt / glitch akibat packet loss, FU tidak lengkap, reorder**
   - Penyebab: DataChannel `{ maxRetransmits: 5 }`, tanpa tracking sequence/FU.
   - Fix: DataChannel reliable ordered, tracking sequence gap, buang frame/FU rusak sampai keyframe berikutnya.
4. **Stream berhenti setelah beberapa detik**
   - Penyebab: decoder WASM 2K di page mengalami backpressure SCTP.
   - Fix: listener biner page difilter; pesan teks `codec`/`recv` tetap diteruskan.
5. **MQTT flaky / stream macet**
   - Fix: watchdog reload 18 detik saat startup; di mode loop juga reload + flush segmen parsial bila RTP berhenti 18 detik.
6. **Segmen 24x7 belum rapi**
   - Fix: rotasi per 5 menit di keyframe, cleanup otomatis 288 segmen, flush saat SIGINT/SIGTERM.

## 4. Rencana / Sisa Pekerjaan
- [x] Baca RTP header (`seq`, `timestamp`, `SSRC`, marker/extension/padding).
- [x] Tracking sequence gap + buang FU tidak lengkap / frame rusak.
- [x] Mux MP4 dengan timestamp RTP asli (bukan fps statis).
- [x] Rekam & mux audio AAC dari SSRC audio.
- [x] Pisahkan remux per segmen + cleanup disk.
- [x] Watchdog reconnect startup & stall.
- [x] Bot Telegram `supervisor.js` (`/start`, `/stop`, `/status`, `/qr`, `/help`) + spawn 1 proses per kamera.
- [x] QR login otomatis dikirim ke Telegram saat session logout (`sendPhoto`), refresh berkala + tombol `/qr`.
- [x] Keep-alive session berkala via fetch in-page (`/api/common/user/info`, `/playback`; `fast-sid` diperpanjang, `s-sid` fixed ~72 jam jadi QR fallback tetap ada).
- [x] Upload segmen selesai via `rclone moveto` (move, bukan copy) per kamera + retry + cron retry file lokal tertunda.
- [x] Retensi storage remote (`retention.js`): cek total per remote; jika > high-water (default 14 GB) hapus file terlama sampai <= target (default 12 GB, setara hapus ~3 GB).
- [x] Cron host terpasang: uploader tiap 5 menit, retensi tiap 15 menit.
- [x] `ecosystem.config.js` untuk PM2 (`bardi-recorder` -> `supervisor.js`).
- [ ] Opsional: evaluasi client standalone tanpa Chromium (HTTP config + MQTT WSS + WebRTC `werift`/`aiortc`) untuk menurunkan RAM 24x7.

## 5. Fitur Operasional (Bot Telegram, rclone, Retensi)
### File baru
- `config.js` — loader `.env` tanpa override env existing + helper boolean/number/daftar kamera.
- `telegram.js` — `sendMessage`, `sendPhoto`, long-poll `getUpdates`.
- `supervisor.js` — satu proses induk: polling bot Telegram + fork 1 `recorder.js` per kamera, auto-restart, kirim QR, command `/start`, `/stop`, `/status`, `/qr`, `/help`.
- `uploader.js` — upload segmen selesai via `rclone moveto` (move/hapus lokal setelah sukses), retry, fallback file tetap lokal; CLI untuk retry file tertunda.
- `retention.js` — retensi per remote: jika total > `STORAGE_HIGH_WATER_GB` (default 14) hapus file terlama sampai <= `STORAGE_TARGET_GB` (default 12); setelah itu auto-hapus **folder remote yang kosong** (pakai `rmdir`, aman—folder berisi file tidak disentuh); mendukung `--dry-run`, `--json`.
- `ecosystem.config.js` — konfigurasi PM2 `bardi-recorder` (auto restart).
- `.env.example` — template konfigurasi; salin ke `.env` lalu isi token/chat/remote.

### Profile per kamera
- 1 kamera: pakai `.chrome-profile`.
- >1 kamera: otomatis copy `.chrome-profile` ke `.profiles/cam0`, `.profiles/cam1`, ... saat pertama start (`.chrome-profile` tidak dihapus/diubah).
- Profile bisa di-override via `BARDI_CAM0_PROFILE`, `BARDI_CAM1_PROFILE`, dst.

### Setup sekali
1. Isi `TELEGRAM_BOT_TOKEN` dan `TELEGRAM_CHAT_ID` di `.env` (kirim pesan ke bot saat `TELEGRAM_CHAT_ID` kosong untuk melihat chat id di log).
2. Buat remote rclone MEGA: `rclone config` (mis. remote `mega-cam0`, `mega-cam1`), lalu isi `RCLONE_REMOTE_CAM0=mega-cam0:bardi/cam0` dan `RCLONE_REMOTE_CAM1=mega-cam1:bardi/cam1` di `.env`.
3. Jalankan supervisor via PM2:
```bash
pm2 start ecosystem.config.js
pm2 save
pm2 logs bardi-recorder
```
4. Cron retry upload + retensi sudah terpasang di crontab root (tiap 5 menit dan 15 menit); log di `logs/uploader.log` dan `logs/retention.log`.

### Catatan MEGA / playback
- Upload rclone biasa (`moveto`) tidak menghasilkan public link/streaming URL. Video tetap bisa diputar lewat aplikasi/web MEGA.
- Web app custom butuh public link (`rclone link`) atau MEGA SDK/proxy streaming; tidak bisa dari URL rclone upload biasa.
- Retensi default: total >14 GB → hapus file terlama sampai <=12 GB (sekitar 3 GB). Ambang bisa diatur di `.env`.

## 5.2 Struktur File Recording (23 Des 2026)
- Lokal: `recordings/YYYY-MM-DD/jam-HH-MM-SS.mp4` (tanggal & jam waktu lokal server, WIB).
- Metadata kamera untuk retry upload: sidecar tersembunyi `recordings/YYYY-MM-DD/.jam-HH-MM-SS.mp4.json` (berisi `camId`), otomatis dihapus setelah upload sukses.
- Remote rclone per kamera: `<remote>:YYYY-MM-DD/jam-HH-MM-SS.mp4` (folder tanggal otomatis dibuat rclone saat `moveto`).
- Uploader cron scan rekursif folder tanggal; cleanup segmen lama juga rekursif.
- File lama di remote sudah dimigrasi ke folder `2026-12-23/` dengan nama `jam-HH-MM-SS.mp4` sesuai jam lokal.

## 5.1 State Deploy Saat Ini (23 Des 2026)
- Kode lengkap; `rclone v1.60.1` terinstall; cron aktif (`uploader.js` tiap 5 menit, `retention.js` tiap 15 menit).
- `.env` lokal ada tapi belum diisi token/chat/remote; `.env` di-ignore git.
- Remote MEGA belum dibuat; PM2 belum dijalankan (nunggu `.env` lengkap).
- `recordings/` saat ini 2 file final 5 menit: cam0 28 MB, cam1 33 MB.
- Tidak ada proses recorder/Chrome/mock yang nyangkut.
- `.chrome-profile` login valid tetap utuh; `.profiles/` belum dibuat (auto saat supervisor start >1 kamera).

## 5.3 Arsip Telegram Sebelum Retensi (23 Des 2026)
- Alur `retention.js`: file tertua dipilih → `rclone copyto` ke temp lokal → `sendDocument` ke `TELEGRAM_ARCHIVE_CHAT_ID` (MP4 utuh, bukan `sendVideo`) → catat manifest → `rclone deletefile --drive-use-trash=false` remote (hapus permanen, tidak masuk trash Google Drive).
- Jika arsip Telegram gagal, file **tidak dihapus** dari remote; retensi berhenti untuk remote itu sampai run berikutnya.
- Manifest: `logs/telegram-archive.jsonl` (key `remote|path|size`, `message_id`, `file_id`, `file_unique_id`, `archived_at`, `deleted`). Dedupe mencegah kirim ulang kalau `deletefile` gagal.
- Lock cron: `logs/retention.lock` (PID) mencegah dua proses retensi bersamaan.
- Config `.env`: `TELEGRAM_ARCHIVE_ENABLED=true`, `TELEGRAM_ARCHIVE_CHAT_ID`, opsional `TELEGRAM_ARCHIVE_BOT_TOKEN`, `TELEGRAM_ARCHIVE_MAX_MB=49`, `TELEGRAM_ARCHIVE_MANIFEST`.
- Test live: `sendDocument` ke channel arsip sukses (`message_id=9`, lalu `deleteMessage` OK); mock test sukses 1 file terarsip lalu terhapus remote, file berikutnya tetap ada; test gagal Telegram memastikan file remote tetap ada.
- Chat arsip terverifikasi: channel `Grand Madani Archive` id `-1006039799032`.
- Folder remote kosong tetap dibersihkan setelah retensi (hanya folder kosong, `rmdir`).

## 5.4 Anti Segmen Kecil (23 Des 2026)
- Watchdog stream stall tidak lagi flush segmen parsial. Buffer segmen dipertahankan melewati reload/reconnect (`onStreamStall`), resync RTP (`videoSeq/audioSeq`), lanjut dari keyframe berikutnya; gap stall dicatat sebagai `stallGapsMs`.
- Segmen yang terlalu pendek dibuang (`MIN_SEGMENT_SEC`, default 300 dtk = `RECORD_SEGMENT_SEC`; toleransi 2 dtk) kecuali saat `--test`/stop manual.
- `RTP_WATCHDOG_SEC` default 30 dtk (sebelumnya hardcoded 18 dtk).
- Log `[skip:camX] segmen terlalu pendek ...` = file parsial dibuang, tidak di-upload.
- `.env` saat ini: `RECORD_SEGMENT_SEC=300`, `MIN_SEGMENT_SEC=300`, `RTP_WATCHDOG_SEC=30`.
- Test: mode loop `RECORD_SEGMENT_SEC=5` + `MIN_SEGMENT_SEC=300` membuang semua segmen pendek dan tidak menulis file; test `--test --duration 20` juga tidak menulis file; supervisor sudah di-restart dan 2 kamera streaming.

## 5.5 Reconnect Cepat & Anti Race Nama File (23 Des 2026)
- Event `DataChannel fmp4Stream closed` / `PC state: disconnected|failed|closed` dari page sekarang memanggil `__bardiStreamLost` → `scheduleReconnect` (debounce `RECONNECT_DEBOUNCE_SEC=2` detik) → reload langsung, tidak menunggu watchdog 30 detik.
- `RECONNECT_GRACE_SEC=25`: setelah halaman selesai reload, minimal 5–25 detik sebelum boleh reload lagi (`lastReloadDoneAt`), mencegah loop reload beruntun sebelum percobaan sebelumnya sempat connect.
- Watchdog `RTP_WATCHDOG_SEC=30` tetap ada sebagai jaring pengaman.
- Gap stall dihitung dari stall pertama sampai RTP kembali (`stallStartedAt` → `[resume] RTP kembali setelah gap Ns`), dipakai untuk syarat minimal durasi segmen.
- Buffer segmen dipertahankan melewati reconnect; reload hanya terjadi saat stream benar-benar putus.
- Nama file segmen diklaim atomik via `claimSegmentFile()`: tulis temp unik `.jam-HH-MM-SS.<camId>.<pid>.part` lalu `linkSync` ke nama final; kalau bentrok (`EEXIST`) pakai `jam-HH-MM-SS-<camId>.mp4`, lalu `-2`, dst. Temp `.part` yatim > 1 jam dibersihkan `cleanupOldSegments`.
- Konfigurasi `.env`: `RECONNECT_DEBOUNCE_SEC=2`, `RECONNECT_GRACE_SEC=25`.
- Upload lock: `uploadRecording()` membuat lock `.jam-HH-MM-SS.mp4.json.lock` (`wx`) sebelum upload dan menghapusnya di `finally`; mencegah race antara upload di proses recorder dan cron `uploader.js` (sebelumnya keduanya upload file yang sama → error md5/source tidak ada di log, meski file tetap terupload). Lock basi > 15 menit dibersihkan otomatis; `UPLOAD_LOCK_WAIT_SEC` default 30 detik.
- Verifikasi live 23:39 WIB: stream putus `23:39:12` → `[stream] cam1 DataChannel fmp4Stream closed` → `[reconnect]` 2 dtk → `[reload] reconnect:` → connected `23:39:33` → `[resume] RTP kembali setelah gap 23.5s` (sebelumnya gap 50–100 dtk). Segmen 5 menit berikutnya tetap penuh (300–302 dtk) dan ter-upload; nama bentrok `-cam0`/`-cam1` berjalan tanpa kehilangan file.

## 6. Perintah Cepat
Test 60 detik satu kamera (headless):
```bash
BARDI_CAM_INDEX=0 node recorder.js --headless --test --duration 60
```

Test paralel dua kamera (butuh copy profile agar Chrome tidak bentrok):
```bash
cp -a .chrome-profile /tmp/bardi-profile-cam0
cp -a .chrome-profile /tmp/bardi-profile-cam1
rm -f /tmp/bardi-profile-cam*/Singleton* /tmp/bardi-profile-cam*/.com.google.Chrome*
BARDI_CAM_INDEX=0 BARDI_CAM_ID_OFFSET=0 BARDI_PROFILE_DIR=/tmp/bardi-profile-cam0 \
  node recorder.js --headless --test --duration 300 &
BARDI_CAM_INDEX=1 BARDI_CAM_ID_OFFSET=1 BARDI_PROFILE_DIR=/tmp/bardi-profile-cam1 \
  node recorder.js --headless --test --duration 300 &
wait
```

Loop recording 24x7 satu proses per kamera (segmen 5 menit, simpan 288 segmen = 24 jam):
```bash
BARDI_CAM_INDEX=0 BARDI_CAM_ID_OFFSET=0 node recorder.js --headless
BARDI_CAM_INDEX=1 BARDI_CAM_ID_OFFSET=1 BARDI_PROFILE_DIR=/tmp/bardi-profile-cam1 node recorder.js --headless
```
(Catatan: untuk dua kamera paralel, masing-masing tetap perlu `BARDI_PROFILE_DIR` berbeda; `.chrome-profile` dipakai salah satu saja.)

Cek hasil video + validasi decode:
```bash
ffprobe -v error -show_entries stream=index,codec_name,codec_tag_string,width,height,sample_rate,channels,nb_frames,duration -show_entries format=duration,size -of default=noprint_wrappers=1 recordings/bardi_cam0_2k_*.mp4
ffmpeg -v error -i recordings/bardi_cam0_2k_*.mp4 -map 0:v:0 -f rawvideo -pix_fmt gray -y /dev/null
ffmpeg -v error -i recordings/bardi_cam0_2k_*.mp4 -map 0:a:0 -f s16le -y /dev/null
```
