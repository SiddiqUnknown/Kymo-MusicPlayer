const SPOTIFY_PARTITION = 'persist:spotify';
const PATHFINDER_URL = 'https://api-partner.spotify.com/pathfinder/v2/query';
const FETCH_PLAYLIST_HASH = '7982b11e21535cd2594badc40030b745671b61a1fa66766e569d45e6364f3422';
const PAGE_SIZE = 200;
const MAX_PAGES = 100;

let headerHookInstalled = false;
let latestAuthHeaders = null;
let activeLoginWindow = null;

function getSpotifySession() {
  const { session } = require('electron');
  return session.fromPartition(SPOTIFY_PARTITION);
}

function ensureHeaderCaptureHook(ses) {
  if (headerHookInstalled) return;
  headerHookInstalled = true;

  ses.webRequest.onBeforeSendHeaders(
    { urls: ['https://api-partner.spotify.com/*', 'https://spclient.wg.spotify.com/*'] },
    (details, callback) => {
      const headers = details.requestHeaders || {};
      const auth = headers.Authorization || headers.authorization;
      const clientToken = headers['client-token'] || headers['Client-Token'];
      if (auth && clientToken) {
        latestAuthHeaders = {
          authorization: auth,
          'client-token': clientToken,
          'app-platform': headers['app-platform'] || 'WebPlayer',
          'spotify-app-version': headers['spotify-app-version'] || ''
        };
      }
      callback({ requestHeaders: details.requestHeaders });
    }
  );
}

function largestSourceUrl(sources) {
  if (!Array.isArray(sources) || sources.length === 0) return undefined;
  const sorted = sources
    .filter(s => typeof s?.url === 'string' && s.url.trim())
    .sort((a, b) => (Number(b?.width) || 0) - (Number(a?.width) || 0));
  return sorted[0]?.url;
}

function normalizePathfinderItem(entry, playlistId, index) {
  const data = entry?.itemV2?.data || entry?.item?.data;
  if (!data || typeof data !== 'object') return null;

  const type = data.__typename;
  if (type === 'RestrictedContent' || type === 'NotFound') return null;

  if (type === 'Episode') {
    const title = typeof data.name === 'string' ? data.name.trim() : '';
    if (!title) return null;
    const durationMs = Number(data.duration?.totalMilliseconds) || 0;
    return {
      id: data.uri || `spotify-${playlistId}-${index}`,
      title,
      artist: data.podcastV2?.data?.name || 'Podcast',
      album: undefined,
      duration: Math.round(durationMs / 1000),
      cover: largestSourceUrl(data.coverArt?.sources),
      spotifyUri: data.uri || undefined,
      audioUrl: undefined,
      previewOnly: false,
      requiresFullAudio: true,
      lyrics: []
    };
  }

  const title = typeof data.name === 'string' ? data.name.trim() : '';
  if (!title) return null;

  const artistItems = Array.isArray(data.artists?.items) ? data.artists.items : [];
  const artists = artistItems
    .map(a => a?.profile?.name || a?.name)
    .filter(Boolean)
    .join(', ');

  const durationMs = Number(
    data.trackDuration?.totalMilliseconds ?? data.duration?.totalMilliseconds
  ) || 0;

  return {
    id: data.uri || `spotify-${playlistId}-${index}`,
    title,
    artist: artists || 'Unknown Artist',
    album: data.albumOfTrack?.name || undefined,
    duration: Math.round(durationMs / 1000),
    cover: largestSourceUrl(data.albumOfTrack?.coverArt?.sources),
    spotifyUri: data.uri || undefined,
    audioUrl: undefined,
    previewOnly: false,
    requiresFullAudio: true,
    lyrics: []
  };
}

function normalizePathfinderPlaylist(playlistV2, items, playlistId) {
  const rawItems = Array.isArray(items) ? items : [];
  const tracks = [];
  const seen = new Set();

  for (let i = 0; i < rawItems.length; i++) {
    const track = normalizePathfinderItem(rawItems[i], playlistId, i);
    if (!track) continue;
    if (seen.has(track.id)) continue;
    seen.add(track.id);
    tracks.push(track);
  }

  const owner = playlistV2?.ownerV2?.data?.name || null;
  const coverSources = playlistV2?.images?.items?.[0]?.sources;
  const cover = largestSourceUrl(coverSources);
  const totalCount = typeof playlistV2?.content?.totalCount === 'number'
    ? playlistV2.content.totalCount
    : null;
  const rawDescription = typeof playlistV2?.description === 'string'
    ? playlistV2.description.trim()
    : '';
  const description = rawDescription
    || (owner ? `Imported from Spotify by ${owner}` : 'Imported from Spotify');

  return {
    name: playlistV2?.name || null,
    owner,
    cover,
    description,
    tracks,
    fetchedTrackCount: tracks.length,
    trackTotal: totalCount ?? tracks.length,
    // Compare raw API slots fetched against totalCount so deleted/restricted
    // placeholders in the playlist do not falsely trigger a truncation warning.
    tracksTruncated: typeof totalCount === 'number' && totalCount > 0
      ? rawItems.length < totalCount
      : false,
    sourceTrackLimit: null,
    via: 'spotify-web-player'
  };
}

async function getSpotifyAuthStatus() {
  try {
    const ses = getSpotifySession();
    const cookies = await ses.cookies.get({ name: 'sp_dc' });
    return { connected: cookies.length > 0 };
  } catch {
    return { connected: false };
  }
}

async function disconnectSpotifyAccount() {
  const ses = getSpotifySession();
  await ses.clearStorageData({ storages: ['cookies', 'localstorage', 'indexdb'] });
  latestAuthHeaders = null;
  return { success: true, connected: false };
}

function connectSpotifyAccount(parentWindow) {
  if (activeLoginWindow && !activeLoginWindow.isDestroyed()) {
    activeLoginWindow.focus();
    return Promise.resolve({ success: false, reason: 'login-already-open' });
  }

  const { BrowserWindow } = require('electron');

  return new Promise((resolve) => {
    let settled = false;
    const finish = async (result) => {
      if (settled) return;
      settled = true;
      activeLoginWindow = null;
      resolve(result);
    };

    const loginWin = new BrowserWindow({
      width: 520,
      height: 740,
      parent: parentWindow && !parentWindow.isDestroyed() ? parentWindow : undefined,
      title: 'Connect Spotify Account - SiddTify',
      autoHideMenuBar: true,
      webPreferences: {
        partition: SPOTIFY_PARTITION,
        nodeIntegration: false,
        contextIsolation: true
      }
    });
    activeLoginWindow = loginWin;

    const checkCompleted = async (url) => {
      if (settled || loginWin.isDestroyed()) return;
      if (typeof url === 'string' && url.startsWith('https://open.spotify.com/')) {
        const status = await getSpotifyAuthStatus();
        if (status.connected) {
          latestAuthHeaders = null;
          loginWin.close();
          finish({ success: true, connected: true });
        }
      }
    };

    loginWin.webContents.on('did-navigate', (_e, url) => { checkCompleted(url); });
    loginWin.webContents.on('did-navigate-in-page', (_e, url) => { checkCompleted(url); });
    loginWin.on('closed', async () => {
      const status = await getSpotifyAuthStatus();
      finish({
        success: status.connected,
        connected: status.connected,
        reason: status.connected ? null : 'cancelled'
      });
    });

    loginWin.loadURL('https://accounts.spotify.com/en/login?continue=https%3A%2F%2Fopen.spotify.com%2F');
  });
}

async function fetchPlaylistViaSpotifyWebPlayer(playlistId, { timeoutMs = 45000 } = {}) {
  if (!playlistId) return { success: false, reason: 'not-a-spotify-playlist' };

  const { BrowserWindow } = require('electron');
  const ses = getSpotifySession();
  ensureHeaderCaptureHook(ses);
  latestAuthHeaders = null;

  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 900,
    webPreferences: {
      partition: SPOTIFY_PARTITION,
      nodeIntegration: false,
      contextIsolation: true
    }
  });
  win.webContents.setAudioMuted(true);

  const deadline = Date.now() + timeoutMs;

  try {
    await win.loadURL(`https://open.spotify.com/playlist/${encodeURIComponent(playlistId)}`);

    const headerDeadline = Math.min(deadline, Date.now() + 18000);
    while (!latestAuthHeaders && Date.now() < headerDeadline) {
      await new Promise(r => setTimeout(r, 200));
    }

    if (!latestAuthHeaders) {
      return { success: false, reason: 'spotify-web-player-no-auth' };
    }

    const capturedHeaders = { ...latestAuthHeaders };
    const payload = await win.webContents.executeJavaScript(`(async () => {
      const headers = ${JSON.stringify(capturedHeaders)};
      const uri = ${JSON.stringify(`spotify:playlist:${playlistId}`)};
      const endpoint = ${JSON.stringify(PATHFINDER_URL)};
      const hash = ${JSON.stringify(FETCH_PLAYLIST_HASH)};
      const pageSize = ${PAGE_SIZE};
      const maxPages = ${MAX_PAGES};

      async function queryPage(offset) {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json;charset=UTF-8' },
          body: JSON.stringify({
            variables: { uri, offset, limit: pageSize, enableWatchFeedEntrypoint: false },
            operationName: 'fetchPlaylist',
            extensions: { persistedQuery: { version: 1, sha256Hash: hash } }
          })
        });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch {}
        return { status: res.status, json, rawError: !json ? text.slice(0, 200) : null };
      }

      const first = await queryPage(0);
      if (first.status !== 200 || !first.json?.data?.playlistV2) {
        return { ok: false, status: first.status, errors: first.json?.errors || first.rawError || null };
      }

      const playlistV2 = first.json.data.playlistV2;
      if (playlistV2.__typename && playlistV2.__typename !== 'Playlist') {
        return { ok: false, typename: playlistV2.__typename };
      }

      const firstBatch = Array.isArray(playlistV2.content?.items) ? playlistV2.content.items : [];
      const allItems = [...firstBatch];
      const totalCount = typeof playlistV2.content?.totalCount === 'number'
        ? playlistV2.content.totalCount
        : null;

      let offset = firstBatch.length;
      let pages = 1;
      while (
        firstBatch.length > 0 &&
        pages < maxPages &&
        (totalCount === null || allItems.length < totalCount)
      ) {
        const next = await queryPage(offset);
        if (next.status !== 200) break;
        const batch = Array.isArray(next.json?.data?.playlistV2?.content?.items)
          ? next.json.data.playlistV2.content.items
          : [];
        if (batch.length === 0) break;
        allItems.push(...batch);
        offset += batch.length;
        pages++;
      }

      return { ok: true, playlistV2, items: allItems };
    })()`, true);

    if (!payload?.ok) {
      if (payload?.typename === 'NotFound' || payload?.status === 404) {
        const auth = await getSpotifyAuthStatus();
        return {
          success: false,
          reason: auth.connected ? 'playlist-unavailable' : 'spotify-playlist-private-or-unavailable'
        };
      }
      return {
        success: false,
        reason: 'spotify-web-player-failed',
        message: payload?.errors ? JSON.stringify(payload.errors).slice(0, 200) : `HTTP ${payload?.status || 'error'}`
      };
    }

    const data = normalizePathfinderPlaylist(payload.playlistV2, payload.items, playlistId);
    if (data.tracks.length === 0) {
      return { success: false, reason: 'no-tracks' };
    }

    return { success: true, data };
  } catch (error) {
    return {
      success: false,
      reason: 'spotify-web-player-threw',
      message: error?.message || 'Unexpected error loading Spotify web player'
    };
  } finally {
    if (!win.isDestroyed()) {
      win.destroy();
    }
  }
}

module.exports = {
  SPOTIFY_PARTITION,
  connectSpotifyAccount,
  disconnectSpotifyAccount,
  fetchPlaylistViaSpotifyWebPlayer,
  getSpotifyAuthStatus,
  normalizePathfinderItem,
  normalizePathfinderPlaylist
};

// Run: node electron/spotifyWebPlayer.js
if (require.main === module) {
  const assert = require('node:assert/strict');

  const samplePlaylist = {
    __typename: 'Playlist',
    name: 'Cid sad',
    description: '',
    ownerV2: { data: { name: 'Cid' } },
    images: {
      items: [
        { sources: [{ url: 'https://img/pl-64.jpg', width: 64 }, { url: 'https://img/pl-640.jpg', width: 640 }] }
      ]
    },
    content: { totalCount: 150 }
  };

  const items = Array.from({ length: 150 }, (_, i) => ({
    itemV2: {
      data: {
        __typename: 'Track',
        uri: `spotify:track:t${i}`,
        name: `Song ${i + 1}`,
        artists: { items: [{ profile: { name: `Artist ${i + 1}` } }] },
        albumOfTrack: {
          name: `Album ${i + 1}`,
          coverArt: {
            sources: [
              { url: `https://img/s${i}-64.jpg`, width: 64 },
              { url: `https://img/s${i}-640.jpg`, width: 640 }
            ]
          }
        },
        trackDuration: { totalMilliseconds: 205400 }
      }
    }
  }));

  const normalized = normalizePathfinderPlaylist(samplePlaylist, items, 'abc123');
  assert.strictEqual(normalized.tracks.length, 150, 'keeps all 150 tracks without 100-track ceiling');
  assert.strictEqual(normalized.tracksTruncated, false);
  assert.strictEqual(normalized.sourceTrackLimit, null);
  assert.strictEqual(normalized.owner, 'Cid');
  assert.strictEqual(normalized.cover, 'https://img/pl-640.jpg');
  assert.strictEqual(normalized.tracks[0].duration, 205);
  assert.strictEqual(normalized.tracks[0].cover, 'https://img/s0-640.jpg');
  assert.strictEqual(normalized.tracks[149].title, 'Song 150');

  // Restricted/unavailable placeholders should not falsely flag truncation when all slots were fetched.
  const withRestricted = normalizePathfinderPlaylist(
    { ...samplePlaylist, content: { totalCount: 2 } },
    [items[0], { itemV2: { data: { __typename: 'RestrictedContent' } } }],
    'abc123'
  );
  assert.strictEqual(withRestricted.tracks.length, 1);
  assert.strictEqual(withRestricted.tracksTruncated, false);

  console.log('spotifyWebPlayer ok');
}
