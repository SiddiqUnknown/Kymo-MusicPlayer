# SiddTify

A custom desktop music player: Electron main process, React renderer, glassmorphism
UI. It imports playlists, searches songs, resolves full-length audio streams and
renders synchronized lyrics.

SiddTify never bundles a downloader or a scraper. Everything optional is detected
at runtime and reported in the UI, so nothing is silently assumed.

## Requirements

- Node.js 24 (see [.nvmrc](.nvmrc))
- [`yt-dlp`](https://github.com/yt-dlp/yt-dlp) — optional but strongly recommended;
  without it, playback is limited to 30-second previews and search is unavailable
  (see below)

## Develop

```sh
npm ci
npm start        # run against the committed dist/bundle.js
npm run dev      # webpack dev server on :3000 + Electron with reload
npm run build    # production renderer bundle + electron-builder installer
npm run check:ipc  # verify every preload channel has a main-process handler
```

## External tool configuration

## yt-dlp (full-length audio)

`yt-dlp` is the preferred source for full-length audio; Invidious and Piped are
fallbacks. When it is available the player stops showing "Preview only (30s)".

SiddTify looks for it in this order:

1. `SIDDTIFY_YT_DLP` — explicit path or command name
2. `yt-dlp` / `youtube-dl` on `PATH`
3. `python -m yt_dlp`, `python3 -m yt_dlp`, `py -m yt_dlp`

Install it yourself, for example `winget install yt-dlp.yt-dlp` or
`pip install -U yt-dlp`. Nothing is installed by the app.

### Playlist import through yt-dlp

`yt-dlp --flat-playlist -J <url>` is used for playlist sources yt-dlp actually
supports (YouTube playlists, SoundCloud sets, Bandcamp, …). It returns every
entry, so there is no 100-track ceiling on that path.

**yt-dlp has no Spotify extractor.** Its extractor list contains 928 modules and
none for Spotify, so `yt-dlp --flat-playlist -J <spotify-url>` exits non-zero
with `Unsupported URL`. SiddTify detects that and moves to the next source rather
than reporting a failure.

## Spotify playlist import

Sources are tried in this order:

| Order | Source | Limit |
|-------|--------|-------|
| 1 | Spotify Web API with your own token | none (full playlist) |
| 2 | `yt-dlp --flat-playlist -J` | n/a for Spotify (unsupported) |
| 3 | Public oEmbed + embed page | 100 tracks |

Set `SPOTIFY_ACCESS_TOKEN` to a token you own to get the complete tracklist for
playlists larger than 100 songs. Without it, imports of large playlists are
capped at 100 tracks and the UI says so explicitly instead of pretending the
import is complete.

## Invidious / Piped instances

| Variable | Purpose |
|----------|---------|
| `SIDDTIFY_INVIDIOUS_INSTANCES` | Comma-separated Invidious API bases, tried first |
| `SIDDTIFY_PIPED_INSTANCES` | Comma-separated Piped API bases, tried first |

Public instances are frequently rate-limited or offline, which is why both
chains run concurrently and the first success wins. Point these at instances you
control for reliable full-length resolution.

## Summary

| Variable | Effect when unset |
|----------|-------------------|
| `SIDDTIFY_YT_DLP` | `yt-dlp` looked up on `PATH`, then Python module |
| `SPOTIFY_ACCESS_TOKEN` | Spotify imports capped at 100 tracks (embed limit) |
| `SIDDTIFY_INVIDIOUS_INSTANCES` | Built-in defaults + public discovery |
| `SIDDTIFY_PIPED_INSTANCES` | Built-in defaults |
