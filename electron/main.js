const { app, BrowserWindow, ipcMain, protocol, screen, shell } = require('electron');
const path = require('node:path');
const http = require('node:http');
const { pathToFileURL } = require('node:url');

const parserModule = import(pathToFileURL(path.join(__dirname, '..', 'src', 'services', 'playlistParser.mjs')).href);
const { resolveFullAudio } = require('./streamResolver.js');
const { fetchPlaylistViaSpotifyWebApi, fetchPlaylistViaYtDlp } = require('./playlistSources.js');
const {
  connectSpotifyAccount,
  disconnectSpotifyAccount,
  fetchPlaylistViaSpotifyWebPlayer,
  getSpotifyAuthStatus
} = require('./spotifyWebPlayer.js');
const { getYtDlpStatusAsync } = require('./ytDlp.js');
const { searchSongs } = require('./searchService.js');
const { fetchTrendingMusic } = require('./trendingService.js');
const { fetchRecommendations } = require('./recommendationService.js');
const { fetchLyrics } = require('./lyricsService.js');
const { loadPlaylists, savePlaylists, normalizePlaylists } = require('./playlistStore.js');
const { loadListenHistory, saveListenHistory, knownPlayedTracks } = require('./listenHistoryStore.js');
const { loadResolvedStreams, saveResolvedStream, isEntryUsable } = require('./streamCacheStore.js');
const { downloadTracks } = require('./offlineService.js');
const { AUDIO_SCHEME, loadOfflineTracks, serveOfflineAudio, deleteOfflineTracks } = require('./offlineStore.js');

const STREAM_CACHE_TTL_MS = 1000 * 60 * 30;
const STREAM_CACHE_LIMIT = 50;
const streamCache = new Map();
const streamCacheInflight = new Map();

function putStreamCache(key, payload) {
  streamCache.delete(key);
  streamCache.set(key, { at: Date.now(), payload });
  while (streamCache.size > STREAM_CACHE_LIMIT) {
    streamCache.delete(streamCache.keys().next().value);
  }
}
// The on-disk half of the same cache, loaded once at startup. A read that misses
// here is a normal miss, not an error, so it is only reported when it fails.
const streamCacheOnDisk = new Map();
// One resolver slot. Two yt-dlp runs at once compete for the same CPU and
// network: two direct resolves measured 5.9s together against 3.8s for one.
// A prefetch for a track the user did not pick must never delay the one they
// did, so a new lookup for a different track aborts the old one.
let activeStreamLookup = null;

let mainWindow = null;
let isDev = false;

// Downloaded audio is handed to <audio> through its own scheme rather than a
// file:// URL, which the packaged window's web security policy refuses. The
// scheme has to be declared before the app is ready, and `standard` is what
// gives it a real origin so a range request is allowed at all.
protocol.registerSchemesAsPrivileged([{
  scheme: AUDIO_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true }
}]);

app.commandLine.appendSwitch('js-flags', '--max-old-space-size=160 --optimize_for_size --expose-gc');
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('disable-domain-reliability');
app.commandLine.appendSwitch('disable-sync');
app.commandLine.appendSwitch('disable-speech-api');
app.commandLine.appendSwitch('disable-extensions');
app.commandLine.appendSwitch('disable-gpu-rasterization');
app.commandLine.appendSwitch('enable-low-end-device-mode');
app.commandLine.appendSwitch('force-gpu-mem-available-mb', '24');
app.commandLine.appendSwitch('num-raster-threads', '2');
app.commandLine.appendSwitch('disable-breakpad');


const waitForDevServer = (url, timeout = 30000) => {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      http.get(url, (res) => {
        if (res.statusCode === 200 || res.statusCode === 404) {
          resolve(true);
        } else {
          retry();
        }
      }).on('error', () => {
        retry();
      });
    };

    const retry = () => {
      if (Date.now() - start > timeout) {
        reject(new Error('Dev server timeout'));
      } else {
        setTimeout(check, 500);
      }
    };

    check();
  });
};

const createWindow = async () => {
  const primaryDisplay = screen.getPrimaryDisplay();
  const { width, height } = primaryDisplay.workAreaSize;

  mainWindow = new BrowserWindow({
    width: Math.min(1400, width),
    height: Math.min(900, height),
    minWidth: 940,
    minHeight: 600,
    frame: false,
    transparent: false,
    titleBarStyle: 'hidden',
    title: 'SiddTify',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: !isDev,
      backgroundThrottling: true
    },
    backgroundColor: '#23212c',
    show: false
    // No icon: assets/ does not exist, and naming a missing file only earns a
    // native_image warning on every launch. Electron falls back to its default.
  });

  mainWindow.on('minimize', () => {
    if (typeof global.gc === 'function') {
      try {
        global.gc();
      } catch {
        // Manual GC trigger is best-effort only.
      }
    }
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    if (isDev) {
      mainWindow.webContents.openDevTools({ mode: 'detach' });
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  if (isDev) {
    try {
      await waitForDevServer('http://localhost:3000');
      await mainWindow.loadURL('http://localhost:3000');
    } catch (err) {
      console.error('[Electron] Failed to connect to dev server:', err);
      mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
    }
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
  }
};

app.whenReady().then(async () => {
  isDev = process.argv.includes('--dev') || process.env.NODE_ENV === 'development';

  // Read the stored stream URLs before the window can ask for one. Awaited
  // deliberately: a resolve that arrived while this was still reading would
  // spawn a yt-dlp run to answer a question the disk already had, which is the
  // exact cost this cache exists to remove. A file read of a few tens of
  // kilobytes, once, at startup.
  try {
    const stored = await loadResolvedStreams();
    const usable = Object.entries(stored.entries).filter(([, entry]) => isEntryUsable(entry));
    for (const [key, entry] of usable) streamCacheOnDisk.set(key, entry);
    console.log(`[StreamResolver] ${usable.length} stored URL(s) still valid`);
    if (stored.reason) console.warn(`[StreamResolver] Could not read the stored URLs (${stored.reason}); they will be rebuilt`);
  } catch (error) {
    console.warn('[StreamResolver] Could not load the stored URLs:', error.message);
  }

  // Serves siddtify-offline://track/<id> straight off disk, with HTTP range
  // support so <audio> can seek. The lookup is against the index, not the
  // requested path, so nothing outside the downloads folder is reachable even
  // by a crafted URL.
  protocol.handle(AUDIO_SCHEME, (request) => {
    try {
      return serveOfflineAudio(request);
    } catch (error) {
      console.error('[Offline] Could not serve local audio:', error);
      return new Response('Not found', { status: 404 });
    }
  });

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

ipcMain.on('window:minimize', () => {
  if (mainWindow) mainWindow.minimize();
});

ipcMain.on('window:maximize', () => {
  if (mainWindow) {
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  }
});

ipcMain.on('window:close', () => {
  if (mainWindow) mainWindow.close();
});

ipcMain.handle('lyrics:fetch', async (event, track) => {
  try {
    const result = await fetchLyrics(track);
    if (result.status === 'synced' || result.status === 'plain') {
      console.log(`[Lyrics] "${track?.title}" -> ${result.status} (${result.lines.length} lines, via ${result.source})`);
    } else {
      console.warn(`[Lyrics] No lyrics for "${track?.title}" (${result.status}${result.reason ? `: ${result.reason}` : ''})`);
    }
    return result;
  } catch (error) {
    console.error('[Lyrics] Fetch failed:', error);
    return { status: 'error', reason: 'fetch-threw', message: error.message };
  }
});

ipcMain.handle('search:songs', async (event, query) => {
  try {
    const result = await searchSongs(query);
    if (result.success) {
      console.log(`[Search] "${result.data.query}" returned ${result.data.results.length} result(s) via ${result.data.instance}`);
    } else {
      // The message names every endpoint that was tried and why each one
      // failed: a search that only reports "it failed" cannot be acted on.
      console.warn(`[Search] Query failed: ${result.reason}${result.message ? ` - ${result.message}` : ''}`);
    }
    return result;
  } catch (error) {
    console.error('[Search] Failed:', error);
    return { success: false, reason: 'search-threw', message: error.message };
  }
});

ipcMain.handle('trending:music', async () => {
  try {
    const result = await fetchTrendingMusic();
    if (result.success) {
      console.log(`[Trending] ${result.data.results.length} track(s) via ${result.data.instance}`);
    } else {
      console.warn(`[Trending] No instance answered: ${result.message}`);
    }
    return result;
  } catch (error) {
    console.error('[Trending] Failed:', error);
    return { success: false, reason: 'trending-threw', message: error.message };
  }
});

ipcMain.handle('recommend:music', async (event, payload) => {
  try {
    // The main process owns the store, so it knows what has been played even
    // if the renderer's list is behind: merging it here means a song the
    // listener has heard cannot come back out of the feed, whatever the
    // renderer believes.
    const known = knownPlayedTracks();
    const request = payload || {};
    const excludeIds = [...(request.excludeIds || []), ...known.map((entry) => entry.id)];
    const excludeKeys = [
      ...(request.excludeKeys || []),
      ...known.map((entry) => `${entry.artist}|${entry.title}`)
    ];
    return await fetchRecommendations({ ...request, excludeIds, excludeKeys });
  } catch (error) {
    console.error('[Recommend] Failed:', error);
    return { success: false, reason: 'recommendation-threw', message: error.message };
  }
});

ipcMain.handle('listenHistory:load', async () => {
  try {
    const result = await loadListenHistory();
    if (result.status === 'loaded') {
      console.log(`[ListenHistory] Loaded ${result.plays.length} play(s) and ${result.played.length} played track(s) from ${result.path}`);
    } else if (result.status === 'empty') {
      console.log('[ListenHistory] No saved history yet');
    } else {
      console.warn(`[ListenHistory] Could not read ${result.path}: ${result.reason}`, result.error || '');
    }
    return result;
  } catch (error) {
    console.error('[ListenHistory] Load failed:', error);
    return { status: 'unreadable', plays: [], reason: 'load-threw', error: error.message };
  }
});

ipcMain.handle('listenHistory:save', async (event, payload) => {
  if (!Array.isArray(payload?.plays)) {
    return { ok: false, reason: 'invalid-payload' };
  }
  try {
    const result = await saveListenHistory(payload.plays, payload.played);
    if (result.ok) {
      console.log(`[ListenHistory] Saved ${result.plays.length} play(s) and ${result.played.length} played track(s) to ${result.path}`);
    } else {
      console.error(`[ListenHistory] Save failed (${result.reason}):`, result.error);
    }
    return result;
  } catch (error) {
    console.error('[ListenHistory] Save failed:', error);
    return { ok: false, reason: 'save-threw', error: error.message };
  }
});

ipcMain.handle('playlists:load', async () => {
  try {
    const result = await loadPlaylists();
    if (result.status === 'loaded') {
      console.log(`[Playlists] Loaded ${result.playlists.length} playlist(s) from ${result.path}`);
    } else if (result.status === 'empty') {
      console.log('[Playlists] No saved playlists yet; starting from the built-in library');
    } else {
      console.warn(`[Playlists] Could not read ${result.path}: ${result.reason}`, result.error || '');
    }
    return result;
  } catch (error) {
    console.error('[Playlists] Load failed:', error);
    return { status: 'unreadable', playlists: [], reason: 'load-threw', error: error.message };
  }
});

ipcMain.handle('playlists:save', async (event, payload) => {
  if (!Array.isArray(payload?.playlists)) {
    return { ok: false, reason: 'invalid-payload' };
  }
  try {
    const normalized = normalizePlaylists(payload.playlists);
    const result = await savePlaylists(normalized);
    if (result.ok) {
      console.log(`[Playlists] Saved ${normalized.length} playlist(s) to ${result.path}`);
    } else {
      console.error(`[Playlists] Save failed (${result.reason}):`, result.error);
    }
    return result;
  } catch (error) {
    console.error('[Playlists] Save failed:', error);
    return { ok: false, reason: 'save-threw', error: error.message };
  }
});

ipcMain.handle('offline:load', async () => {
  try {
    const { tracks, dir } = await loadOfflineTracks();
    const list = Object.values(tracks);
    console.log(`[Offline] ${list.length} track(s) available in ${dir}`);
    return { success: true, tracks: list };
  } catch (error) {
    console.error('[Offline] Load failed:', error);
    return { success: false, reason: 'offline-load-threw', message: error.message };
  }
});

ipcMain.handle('offline:download', async (event, payload) => {
  const tracks = Array.isArray(payload?.tracks) ? payload.tracks : [];
  if (tracks.length === 0) return { ok: true, downloaded: [], alreadyHave: [], failed: [], tracks: {} };

  console.log(`[Offline] Downloading ${tracks.length} track(s)`);
  try {
return await downloadTracks(tracks, {
        // isDestroyed() only narrows the window in which the window can go away;
        // it still throws between the check and the send. The whole call is
        // guarded because a closed window must not fail a download that is
        // otherwise going fine.
        onProgress: (progress) => {
          try {
            if (event.sender.isDestroyed()) return;
            event.sender.send('offline:progress', progress);
          } catch {
            // The renderer went away mid-download; the main process keeps going.
          }
        }
      });
  } catch (error) {
    console.error('[Offline] Download failed:', error);
    // Same shape as downloadTracks' success path: the renderer reads
    // result.downloaded / result.alreadyHave / result.failed unconditionally,
    // so omitting them here turns a caught download error into a TypeError
    // instead of the message it was supposed to report.
    return { ok: false, reason: 'offline-download-threw', message: error.message, downloaded: [], alreadyHave: [], failed: [], tracks: {} };
  }
});

ipcMain.handle('offline:delete', async (event, payload) => {
  const ids = Array.isArray(payload?.ids) ? payload.ids : [];
  if (ids.length === 0) return { ok: true, removed: [], failed: [] };

  try {
    const result = await deleteOfflineTracks(ids);
    console.log(`[Offline] Deleted ${result.removed.length} track(s), ${result.failed.length} failed`);
    return result;
  } catch (error) {
    console.error('[Offline] Delete failed:', error);
    return { ok: false, removed: [], failed: [], reason: 'delete-threw', message: error.message };
  }
});

ipcMain.handle('tools:status', async () => {
  // Probing yt-dlp spawns child processes, so a throw here would otherwise
  // reject the renderer promise instead of resolving the shape the bridge reads.
  // The async status is the only caller that reads `yt-dlp --version`, which
  // costs a full yt-dlp startup. Answering it asynchronously keeps that cost
  // off the main process event loop while the window is still coming up.
  try {
    const [ytDlp, spotifyAuth] = await Promise.all([
      getYtDlpStatusAsync(),
      getSpotifyAuthStatus()
    ]);
    return {
      success: true,
      data: {
        ytDlp,
        spotifyTokenConfigured: Boolean(process.env.SPOTIFY_ACCESS_TOKEN?.trim()),
        spotifyConnected: Boolean(spotifyAuth?.connected),
        resolvers: {
          invidiousInstances: (process.env.SIDDTIFY_INVIDIOUS_INSTANCES || '').split(',').filter(Boolean).length || null,
          pipedInstances: (process.env.SIDDTIFY_PIPED_INSTANCES || '').split(',').filter(Boolean).length || null
        }
      }
    };
  } catch (error) {
    console.error('[Tools] Status probe failed:', error);
    return { success: false, reason: 'tools-threw', message: error.message };
  }
});

ipcMain.handle('spotify:authStatus', async () => getSpotifyAuthStatus());

ipcMain.handle('spotify:connect', async () => connectSpotifyAccount(mainWindow));

ipcMain.handle('spotify:disconnect', async () => disconnectSpotifyAccount());

// A single Spotify track link, read through the public oEmbed endpoint: no API
// key, no OAuth, no Web API token. It answers with title, artist and artwork,
// which is exactly what a song record needs before YouTube is asked for the
// audio - see the renderer's import handler.
ipcMain.handle('spotify:fetchTrack', async (event, url) => {
  const raw = typeof url === 'string' ? url.trim() : '';
  if (!raw) return { success: false, reason: 'empty-url' };

  const { extractSpotifyTrackId, spotifyOembedUrl, parseTrackOembedPayload } = await parserModule;
  const trackId = extractSpotifyTrackId(raw);
  if (!trackId) return { success: false, reason: 'not-a-track-url' };

  try {
    const response = await fetch(spotifyOembedUrl(raw), {
      signal: AbortSignal.timeout(12000),
      headers: { 'User-Agent': 'SiddTify/1.0 (Electron desktop app)', Accept: 'application/json' }
    });
    if (!response.ok) return { success: false, reason: `http-${response.status}` };

    const track = parseTrackOembedPayload(await response.json());
    if (!track) return { success: false, reason: 'no-metadata' };

    // Spotify omits author_name for track links, so the artist usually only
    // arrives with the YouTube match; logging it would just print "null".
    console.log(`[Spotify] Track resolved from oEmbed: "${track.title}"${track.artist ? ` - ${track.artist}` : ''}`);
    return { success: true, data: { ...track, spotifyUrl: raw } };
  } catch (error) {
    return { success: false, reason: error?.name === 'TimeoutError' ? 'timeout' : 'network-error', message: error?.message };
  }
});

ipcMain.handle('spotify:fetchPlaylist', async (event, url) => {
  const raw = typeof url === 'string' ? url.trim() : '';
  if (!raw) return { success: false, reason: 'empty-url' };

  const { extractSpotifyPlaylistId, spotifyOembedUrl, spotifyEmbedUrl, normalizeSpotifyPlaylist, parseOembedPayload, extractEmbedStatus, normalizeYoutubeUrl } = await parserModule;

  // A live broadcast has two addresses - /live/ID and /watch?v=ID - and they
  // are the same video. The canonical one is used from here on, so the
  // validator, yt-dlp and the library all speak about the same thing and the
  // two forms do not become two imports.
  const normalized = normalizeYoutubeUrl(raw);

  const playlistId = extractSpotifyPlaylistId(normalized);
  const attempts = [];

  // 1. Official Spotify Web API with the user's own token: complete tracklist,
  //    no 100-track embed ceiling.
  let webPlayerReason = null;
  if (playlistId) {
    const webApi = await fetchPlaylistViaSpotifyWebApi(normalized);
    if (webApi.success) {
      console.log(`[Spotify] Imported ${webApi.data.fetchedTrackCount}/${webApi.data.trackTotal ?? '?'} tracks via Web API`);
      return { success: true, data: { ...webApi.data, sourceUrl: normalized }, attempts };
    }
    attempts.push(`spotify-web-api:${webApi.reason}`);

    // 2. Spotify Web Player Pathfinder (hidden Chromium session): fetches the
    //    complete paginated playlist without requiring a developer token.
    const webPlayer = await fetchPlaylistViaSpotifyWebPlayer(playlistId);
    if (webPlayer.success) {
      console.log(`[Spotify] Imported ${webPlayer.data.fetchedTrackCount}/${webPlayer.data.trackTotal ?? '?'} tracks via Web Player`);
      return { success: true, data: { ...webPlayer.data, sourceUrl: normalized }, attempts };
    }
    webPlayerReason = webPlayer.reason;
    attempts.push(`spotify-web-player:${webPlayer.reason}`);
  }

  // 3. yt-dlp playlist metadata. Supports YouTube/SoundCloud/Bandcamp playlists,
  //    but yt-dlp has no Spotify extractor, so Spotify falls through here.
  const ytdlp = await fetchPlaylistViaYtDlp(normalized);
  if (ytdlp.success) {
    console.log(`[Spotify] Imported ${ytdlp.data.fetchedTrackCount} tracks via yt-dlp`);
    return { success: true, data: { ...ytdlp.data, sourceUrl: normalized }, attempts };
  }
  attempts.push(`yt-dlp:${ytdlp.reason}`);

  if (!playlistId) {
    return { success: false, reason: 'no-supported-playlist-source', attempts, message: ytdlp.message || null };
  }

  // 4. Public embed page: real metadata but capped at 100 tracks.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  const userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

  const fetchText = async (target) => {
    const response = await fetch(target, {
      signal: controller.signal,
      headers: { 'User-Agent': userAgent, 'Accept-Language': 'en' }
    });
    if (!response.ok) {
      const error = new Error(`HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return await response.text();
  };

  try {
    const oembedUrl = spotifyOembedUrl(raw);
    const embedUrl = spotifyEmbedUrl(playlistId);

    let oembed = null;
    let oembedError = null;
    let embedHtml = null;
    let embedError = null;

    const results = await Promise.allSettled([
      fetchText(oembedUrl).then((text) => { oembed = parseOembedPayload(JSON.parse(text)); }),
      fetchText(embedUrl).then((text) => { embedHtml = text; })
    ]);

    if (results[0].status === 'rejected') oembedError = results[0].reason;
    if (results[1].status === 'rejected') embedError = results[1].reason;

    if (oembedError) console.warn('[Spotify] oEmbed failed:', oembedError.message);
    if (embedError) console.warn('[Spotify] embed fetch failed:', embedError.message);

    const playlist = normalizeSpotifyPlaylist({ playlistId, oembed, embedHtml });

    if (playlist.tracks.length === 0) {
      const embedPage = embedHtml ? extractEmbedStatus(embedHtml) : null;
      const unavailable = embedPage?.status && embedPage.status >= 400;
      if (unavailable) {
        return {
          success: false,
          reason: webPlayerReason === 'spotify-playlist-private-or-unavailable'
            ? 'spotify-playlist-private-or-unavailable'
            : 'playlist-unavailable',
          attempts,
          message: `Spotify embed returned ${embedPage.status} (${embedPage.title || 'unknown'})`
        };
      }
      return {
        success: false,
        reason: 'no-tracks',
        attempts,
        message: [
          oembedError ? `oEmbed: ${oembedError.message}` : null,
          embedError ? `embed: ${embedError.message}` : null
        ].filter(Boolean).join(' | ') || 'No track data found in Spotify embed payload.'
      };
    }

    return { success: true, data: { ...playlist, via: 'spotify-embed', sourceUrl: normalized }, attempts };
  } catch (error) {
    console.error('[Spotify] fetch failed:', error);
    return { success: false, reason: error.name === 'AbortError' ? 'timeout' : 'network-error', attempts, message: error.message };
  } finally {
    clearTimeout(timer);
  }
});

ipcMain.handle('stream:resolveFullAudio', async (event, track) => {
  const title = typeof track?.title === 'string' ? track.title.trim() : '';
  const artist = typeof track?.artist === 'string' ? track.artist.trim() : '';
  const durationSeconds = Number(track?.duration) || 0;
  const force = track?.force === true;
  const background = track?.background === true;
  // A track that came from search or a yt-dlp import already names its video;
  // resolve that instead of searching the title again.
  const sourcePageUrl = typeof track?.sourcePageUrl === 'string' ? track.sourcePageUrl.trim() : '';

  if (!title && !sourcePageUrl) return { success: false, reason: 'missing-title' };

  const cacheKey = `${normalizeCacheKey(sourcePageUrl || title)}|${normalizeCacheKey(artist)}`;
  const cached = streamCache.get(cacheKey);
  if (!force && cached && Date.now() - cached.at < STREAM_CACHE_TTL_MS) {
    return { ...cached.payload, cached: true };
  }

  // The in-memory cache dies with the process, so a song played yesterday pays
  // the full yt-dlp run again today - about 3.4 seconds measured here. The URLs
  // themselves live around six hours and carry their own expiry, so they are
  // kept on disk too and re-read at launch. Only reached when the memory cache
  // misses, and never for a forced retry: that path exists because the URL we
  // handed out is exactly the one that just failed.
  if (!force) {
    const onDisk = streamCacheOnDisk.get(cacheKey);
    if (onDisk && isEntryUsable(onDisk)) {
      const payload = {
        success: true,
        data: {
          audioUrl: onDisk.audioUrl,
          provider: onDisk.provider,
          matchedTitle: onDisk.matchedTitle || null,
          resolvedDuration: onDisk.durationSeconds || null,
          metadataDuration: durationSeconds || null
        }
      };
      // Lift it into memory so the next ask in this session is a Map hit.
      putStreamCache(cacheKey, payload);
      console.log(`[StreamResolver] Reusing stored URL for "${title || sourcePageUrl}"`);
      return { ...payload, cached: true, fromDisk: true };
    }
  }

  // Prefetch and playback can ask for the same track at the same time; sharing
  // the in-flight lookup keeps that from spawning a second yt-dlp run. A forced
  // retry joins it too: the work in progress is the fresh work it wants.
  const inflight = streamCacheInflight.get(cacheKey);
  if (inflight) {
    console.log(`[StreamResolver] Reusing in-flight resolution for "${title || sourcePageUrl}"`);
    return { ...(await inflight), cached: true };
  }

  // Abort whatever was running for a different track. A prefetch is always the
  // older request: it starts after the current track, while a click is the
  // newest thing the user asked for.
  if (activeStreamLookup && activeStreamLookup.cacheKey !== cacheKey) {
    if (background) {
      return { success: false, reason: 'aborted' };
    }
    const previous = activeStreamLookup;
    previous.controller.abort();
    // Drop it now rather than waiting for its finally: a request for that same
    // track in the next tick must start fresh, not join the aborted promise.
    if (streamCacheInflight.get(previous.cacheKey) === previous.lookup) {
      streamCacheInflight.delete(previous.cacheKey);
    }
    activeStreamLookup = null;
  }

  const controller = new AbortController();
  console.log(`[StreamResolver] Resolving "${title}" - ${artist} (${durationSeconds}s)${force ? ' [retry]' : ''}${sourcePageUrl ? ' [direct]' : ''}`);
  const lookup = (async () => {
    const outcome = await resolveFullAudio({ title, artist, durationSeconds, sourcePageUrl }, { signal: controller.signal });

    if (outcome.success) {
      const payload = {
        success: true,
        data: {
          audioUrl: outcome.data.audioUrl,
          provider: outcome.data.provider,
          matchedTitle: outcome.data.matchedTitle || null,
          resolvedDuration: outcome.data.durationSeconds || null,
          metadataDuration: durationSeconds || null
        }
      };
      putStreamCache(cacheKey, payload);
      console.log(`[StreamResolver] Resolved via ${payload.data.provider}: "${payload.data.matchedTitle}"`);
      // Persisted in the background: the player is already unblocked by the
      // in-memory write, and a slow disk must not sit in the way of playback.
      saveResolvedStream(cacheKey, {
        audioUrl: payload.data.audioUrl,
        provider: payload.data.provider,
        matchedTitle: payload.data.matchedTitle,
        durationSeconds: payload.data.resolvedDuration
      }).then((saved) => {
        if (!saved.ok) console.warn('[StreamResolver] Could not store the resolved URL:', saved.reason);
      });
      return payload;
    } else if (outcome.reason === 'aborted') {
      console.log(`[StreamResolver] Cancelled "${title || sourcePageUrl}"`);
    } else {
      console.warn(`[StreamResolver] No match for "${title || sourcePageUrl}" (${outcome.reason})`);
      if (outcome.attempts?.length) console.warn(`[StreamResolver] Attempts: ${outcome.attempts.join(' | ')}`);
    }

    return outcome;
  })();

  const entry = { cacheKey, controller, lookup, background };
  activeStreamLookup = entry;
  streamCacheInflight.set(cacheKey, lookup);
  try {
    return await lookup;
  } finally {
    // Identity checks: a new request may already own the slot by now.
    if (streamCacheInflight.get(cacheKey) === lookup) streamCacheInflight.delete(cacheKey);
    if (activeStreamLookup === entry) activeStreamLookup = null;
  }
});

function normalizeCacheKey(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

// Only web URLs may reach the OS handler. shell.openExternal hands the string to
// whatever the platform has registered for the scheme, so anything else -
// file:, smb:, a custom app scheme - would let a renderer-supplied URL launch
// an arbitrary local handler.
const EXTERNAL_URL_PATTERN = /^https?:\/\//i;

ipcMain.handle('shell:openExternal', async (event, url) => {
  const raw = typeof url === 'string' ? url.trim() : '';
  if (!EXTERNAL_URL_PATTERN.test(raw)) {
    return { ok: false, reason: 'unsupported-url' };
  }

  try {
    await shell.openExternal(raw);
    return { ok: true, url: raw };
  } catch (error) {
    console.error('[Shell] Could not open external URL:', error);
    return { ok: false, reason: 'open-failed', message: error.message };
  }
});
