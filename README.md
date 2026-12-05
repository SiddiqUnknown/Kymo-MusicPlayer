<div align="center">

<img src="assets/icon.png" alt="SiddTify Logo" width="112" height="112" />

# SiddTify

**A lightweight, open-source music player for Android & Desktop built with Tauri v2, Rust, and React — featuring Apple Music–inspired Liquid Glass UI, Spotify/YouTube playlist import, synced lyrics, offline downloads, and background playback.**

[![GitHub Stars](https://img.shields.io/github/stars/SiddiqUnknown/Siddtify-MusicPlayer?style=for-the-badge&logo=github&color=22c55e)](https://github.com/SiddiqUnknown/Siddtify-MusicPlayer/stargazers)
[![Latest Release](https://img.shields.io/github/v/release/SiddiqUnknown/Siddtify-MusicPlayer?style=for-the-badge&logo=android&label=Android%20APK&color=0ea5e9)](https://github.com/SiddiqUnknown/Siddtify-MusicPlayer/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-a855f7?style=for-the-badge)](LICENSE)
[![Support on Saweria](https://img.shields.io/badge/Support-Saweria-f59e0b?style=for-the-badge&logo=buymeacoffee&logoColor=white)](https://saweria.co/SiddiqNakKaya)

<br />

**[Download Latest Android APK](https://github.com/SiddiqUnknown/Siddtify-MusicPlayer/releases/latest)** · **[Report a Bug](https://github.com/SiddiqUnknown/Siddtify-MusicPlayer/issues)** · **[Support the Project](https://saweria.co/SiddiqNakKaya)**

</div>

---

## Why SiddTify?

- **Liquid Glass & Glassmorphism UI** — Adaptive album-art ambient backdrop on desktop and a floating pill dock, swipeable Now Playing sheet, and tactile controls on Android.
- **Standalone Android App (Pure Rust Backend)** — Streams full-length audio directly on your phone without needing a PC server or external `yt-dlp` binary.
- **Native Android Media Controls** — Full lockscreen & notification shade controls (`MediaSessionCompat` + `ForegroundService`), cover artwork, headphone-unplug pause, and background playback when the screen is off.
- **Spotify & YouTube Playlist Import** — Paste a public Spotify or YouTube playlist/track URL to bring your library in seconds, with artwork backfill and re-sync support.
- **Personalized "For You" & Global Charts** — Discovers related artists and top tracks tailored to your listening history and library, backed by Deezer charts and recommendations.
- **Synced Lyrics & Offline Mode** — Real-time synchronized lyrics view and local offline audio downloads for listening without internet.
- **In-App Android Updates** — Automatic update banner powered by GitHub Releases so newer builds install cleanly right over your existing app.

---

## Download (Android)

1. Open the **[Latest Release](https://github.com/SiddiqUnknown/Siddtify-MusicPlayer/releases/latest)** page on your Android device (ARM64 / `aarch64`).
2. Download **`SiddTify-arm64-release.apk`** and install it.
3. Grant **Notifications** permission on first launch for lockscreen controls and background playback.
4. Future releases will notify you directly inside the app with a one-tap **Perbarui** prompt.

---

## Tech Stack

| Layer | Technology |
|-------|------------|
| App Shell & Mobile | [Tauri v2](https://v2.tauri.app/) (Windows Desktop + Android `aarch64`) |
| Backend | Rust (`tokio`, `reqwest`, `serde`, pure-Rust InnerTube + Deezer) |
| Android Media | Kotlin `MediaPlaybackService` (`MediaSessionCompat`, `MediaStyle` ForegroundService) |
| Frontend | React 18, Webpack 5, Lucide Icons, custom CSS Glassmorphism & Liquid Glass |
| CI / CD | GitHub Actions automated signed Android APK & GitHub Releases |

---

## Develop from Source

### Prerequisites
- **Node.js 24+**
- **Rust** (`rustup`, stable toolchain)
- Optional on Desktop: [`yt-dlp`](https://github.com/yt-dlp/yt-dlp) on `PATH` (for fastest desktop full-length audio resolution; Android uses the built-in pure-Rust resolver)

### Commands

```bash
npm ci
npm run build:renderer   # lint + production React bundle (dist/bundle.js)
npm test                 # run JS & service unit checks
cd src-tauri && cargo test
```

### Optional Environment Variables (Desktop)

| Variable | Effect when unset |
|----------|-------------------|
| `SIDDTIFY_YT_DLP` | Looks up `yt-dlp` on `PATH`, then falls back to pure-Rust InnerTube |
| `SPOTIFY_ACCESS_TOKEN` | Public Spotify embed import (up to 100 tracks per playlist) |
| `SIDDTIFY_INVIDIOUS_INSTANCES` | Uses built-in fallback instances |

---

## Support & Star

If SiddTify makes listening to music better for you, consider:
- Leaving a **⭐ Star** on this repository — it helps others discover the project!
- Supporting development via **[Saweria](https://saweria.co/SiddiqNakKaya)**.

---

## License

Released under the [MIT License](LICENSE).
