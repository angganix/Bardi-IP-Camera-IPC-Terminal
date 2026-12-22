# Bardi IP Camera 2K HEVC Recorder — Notes

Catatan state teknis hasil forensik `https://ipc.bardi.co.id/playback` dan test perekaman 2K (`2560x1440` HEVC) via WebRTC DataChannel.

## 1. Status Saat Ini (Working)
- Script: `recorder.js` (Node.js + `puppeteer-core` + `ffmpeg`).
- Mode headless pakai profile tersimpan di `.chrome-profile/` (sudah login akun Bardi Smart Home).
- Berhasil rekam **2 kamera sekaligus** (`Pos Depan` & `Pos Belakang`):
  - `cam0`: `hevc` (`hvc1`), `2560x1440`, `3.01 MB`, `4811` paket RTP
  - `cam1`: `hevc` (`hvc1`), `2560x1440`, `3.25 MB`, `4590` paket RTP
- Tanpa re-encode: raw RTP H.265 di-depacketize (RFC 7798) ke Annex-B `.hevc`, lalu remux `ffmpeg -c:v copy -tag:v hvc1` ke `.mp4`.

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

## 3. Masalah Stabilitas & Lag (Yang Harus Diperbaiki)
1. **Video tampak lag / durasi salah (~106s–111s untuk rekaman 60s)**
   - Penyebab utama: remux saat ini pakai `-r 15` statis untuk raw Annex-B `.hevc`, padahal fps asli kamera berubah-ubah (terutama malam hari, atau ada packet loss).
   - Akibat: timestamp frame melebar (slow-mo / patah-patah).
2. **Audio belum ikut direkam**
   - Saat ini paket selain `vSsrc` (termasuk audio SSRC) dibuang.
3. **Urutan & kehilangan paket RTP belum ditangani**
   - DataChannel `fmp4Stream` dibuat dengan `{ maxRetransmits: 5 }`. Paket bisa datang out-of-order atau hilang.
   - `createHevcRtpDepacketizer` belum pakai jitter/reorder buffer berdasarkan RTP `sequence number` (bytes 2–3).
   - Belum mendeteksi `sequence gap` saat merakit FU (Fragmentation Unit type 49), jadi potongan frame rusak bisa tetap ditulis ke file.
4. **Auto-reconnect / Watchdog 24x7 belum aktif**
   - Belum ada mekanisme deteksi stream mati (`packets` tidak bertambah / `PC state: disconnected|failed`) dan reload/reconnect otomatis.
   - `recorder.js` juga belum menutup/meremux segmen secara non-blocking saat rotasi file tiap 5 menit di mode loop.

## 4. Rencana Perbaikan Berikutnya
- [ ] Baca **RTP header** (`seqNum` uint16 BE offset 2, `timestamp` uint32 BE offset 4, `marker` bit offset 1) di `recorder.js`.
- [ ] Tambahkan **reorder buffer** singkat berbasis `seqNum` (wrap-around 65535) dan buang FU tidak lengkap jika ada gap sequence.
- [ ] Hitung durasi & FPS asli dari delta `timestamp` (`clock = 90000 Hz`), atau mux langsung lewat `ffmpeg`/MKV dengan timestamp real (bukan `-r 15` hardcode).
- [ ] Tambahkan dukungan **audio track** (mux audio SSRC dari JSON `recv`).
- [ ] Pisahkan fungsi remux per segmen di mode loop 24x7 (non-blocking) + auto-cleanup kapasitas disk.
- [ ] Tambahkan **watchdog** reconnect per kamera & auto-restart jika Chrome crash atau sesi login expired.
- [ ] Evaluasi migrasi ke **client standalone tanpa Chromium** (HTTP config + MQTT WSS + WebRTC `werift`/`aiortc`) untuk menurunkan pemakaian RAM 24x7.

## 5. Perintah Cepat
Test 60 detik (headless):
```bash
node recorder.js --headless --test --duration 60
```

Loop recording 24x7 (segmen 5 menit, simpan 288 segmen = 24 jam):
```bash
node recorder.js --headless
```

Cek hasil video:
```bash
ffprobe -v error -show_entries stream=codec_name,width,height,r_frame_rate -show_entries format=duration,size -of default=noprint_wrappers=1 recordings/bardi_cam0_2k_*.mp4
```
