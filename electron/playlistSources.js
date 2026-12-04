const { runYtDlp, getYtDlpStatus, ytDlpTrackId } = require('./ytDlp.js');

const SPOTIFY_API = 'https://api.spotify.com/v1';
const SPOTIFY_PAGE_SIZE = 50;
const SPOTIFY_MAX_PAGES = 40;

async function fetchJson(url, { headers = {}, timeoutMs = 15000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'SiddTify/1.0', ...headers }
    });
    if (!response.ok) {
      const error = new Error(`HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

function extractSpotifyPlaylistId(url) {
  const raw = String(url || '').trim();
  const match = raw.match(/spotify\.com\/(?:intl-[a-z-]+\/)?playlist\/([A-Za-z0-9]+)/);
  return match ? match[1] : null;
}

/**
 * Official Spotify Web API with the user's own access token.
 * This is the only supported way to read a playlist that has more than the
 * 100 tracks the public embed page exposes. Reads SPOTIFY_ACCESS_TOKEN.
 */
async function fetchPlaylistViaSpotifyWebApi(url) {
  const token = process.env.SPOTIFY_ACCESS_TOKEN?.trim();
  if (!token) return { success: false, reason: 'spotify-token-missing' };

  const playlistId = extractSpotifyPlaylistId(url);
  if (!playlistId) return { success: false, reason: 'not-a-spotify-playlist' };

  const authHeaders = { Authorization: `Bearer ${token}` };

  let playlist;
  try {
    playlist = await fetchJson(`${SPOTIFY_API}/playlists/${playlistId}`, { headers: authHeaders });
  } catch (error) {
    if (error.status === 401 || error.status === 403) return { success: false, reason: 'spotify-token-invalid', message: error.message };
    if (error.status === 404) return { success: false, reason: 'playlist-unavailable', message: error.message };
    return { success: false, reason: 'spotify-api-error', message: error.message };
  }

  const items = [];
  let total = playlist?.tracks?.total ?? null;
  let offset = 0;
  let pages = 0;

  while (pages < SPOTIFY_MAX_PAGES) {
    let page;
    try {
      page = await fetchJson(`${SPOTIFY_API}/playlists/${playlistId}/tracks?limit=${SPOTIFY_PAGE_SIZE}&offset=${offset}`, { headers: authHeaders });
    } catch (error) {
      if (error.status === 401 || error.status === 403) return { success: false, reason: 'spotify-token-invalid', message: error.message };
      return { success: false, reason: 'spotify-api-error', message: error.message };
    }

    const batch = Array.isArray(page?.items) ? page.items : [];
    items.push(...batch.map(entry => normalizeWebApiTrack(entry?.track)).filter(Boolean));
    pages++;

    total = page?.total ?? total;
    const nextOffset = page?.next ? new URL(page.next).searchParams.get('offset') : null;
    if (!page?.next || batch.length === 0) break;
    offset = Number(nextOffset ?? offset + batch.length);
  }

  return {
    success: true,
    data: {
      name: playlist?.name || null,
      owner: playlist?.owner?.display_name || null,
      cover: playlist?.images?.[0]?.url || undefined,
      description: playlist?.owner?.display_name
        ? `Imported from Spotify by ${playlist.owner.display_name}`
        : 'Imported from Spotify via Spotify Web API',
      tracks: items,
      fetchedTrackCount: items.length,
      trackTotal: total,
      tracksTruncated: typeof total === 'number' ? items.length < total : false,
      sourceTrackLimit: null,
      via: 'spotify-web-api'
    }
  };
}

function normalizeWebApiTrack(track) {
  if (!track || !track.id) return null;
  return {
    id: track.uri || `spotify:track:${track.id}`,
    title: track.name,
    artist: (track.artists || []).map(a => a?.name).filter(Boolean).join(', ') || 'Unknown Artist',
    album: track.album?.name,
    duration: Math.round((Number(track.duration_ms) || 0) / 1000),
    // Largest image, not images[0]: the Web API orders those 64px first, which
    // is a blurry square next to the rest of the app.
    cover: (track.album?.images || []).slice().sort((a, b) => (b?.width || 0) - (a?.width || 0))[0]?.url,
    spotifyUri: track.uri,
    // The Web API does not expose preview URLs for every track.
    audioUrl: track.preview_url || undefined,
    previewOnly: Boolean(track.preview_url),
    requiresFullAudio: true,
    lyrics: []
  };
}

/**
 * Whether a URL points at a playlist rather than a single track.
 *
 * The two are told apart by the shape of the link: a playlist lives under
 * /playlist, /sets or /album, and a video under /watch, /shorts, /live or
 * youtu.be. A video that happens to sit in a playlist - a watch link with a
 * list parameter - is still a video, and the user pasted one track.
 */
function isPlaylistUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) return false;

  let parsed = null;
  try { parsed = new URL(raw); } catch { /* not a URL: fall through to the shapes */ }

  const path = (parsed ? parsed.pathname : raw).toLowerCase();
  const params = parsed?.searchParams || null;
  const host = (parsed?.hostname || '').toLowerCase();

  // A video link wins over a playlist it happens to sit in.
  if (params?.has('v')) return false;
  if (host.includes('youtu.be') || /\/shorts\/|\/live\/|\/embed\/|\/v\//.test(path)) return false;

  if (params?.has('list')) return true;
  return /\/playlist\/|\/sets\/|\/album\//.test(path);
}

/**
 * Whether a video is still being broadcast, or is a recording of one.
 *
 * A stream that is running has no length and only ever offers HLS, which the
 * player cannot open - there is nothing to import yet. A recording of one is
 * an ordinary video with a length, and plays like any other: that is the
 * difference between `was_live` and a live stream, and the two must not be
 * treated as the same thing.
 */
function liveStateOf(entry) {
  const status = String(entry?.live_status || '').toLowerCase();
  if (entry?.is_live === true || status === 'is_live' || status === 'is_upcoming') return 'live';
  if (entry?.was_live === true || status === 'was_live') return 'recording';
  return 'normal';
}

/**
 * One video as a song record.
 *
 * The duration is kept as it was: a recording of a three hour broadcast is
 * three hours long, and the player needs the real length for its slider.
 */
function normalizeVideoEntry(entry) {
  const title = entry?.title;
  if (!title) return null;
  const uploader = entry?.uploader || entry?.channel || entry?.artist || '';

  return {
    // Shared with the live search parser so the same video always gets the
    // same id, whichever route found it.
    id: ytDlpTrackId(entry, 0),
    title: String(title),
    artist: String(uploader) || 'Unknown Artist',
    album: entry?.album || undefined,
    duration: Number(entry?.duration) || 0,
    cover: Array.isArray(entry?.thumbnails) && entry.thumbnails.length ? entry.thumbnails.at(-1)?.url : undefined,
    sourcePageUrl: entry?.webpage_url || entry?.original_url || undefined,
    // No stream URL yet: the player resolves a playable stream on demand.
    audioUrl: undefined,
    requiresFullAudio: true,
    lyrics: []
  };
}

/**
 * One video through yt-dlp, as a playlist of one track.
 *
 * This is the path a single link takes: a recording of a live broadcast, an
 * upload of a set, a plain video. It is asked for the video itself rather than
 * for a flat playlist, because yt-dlp returns no entries at all for a single
 * video - that is why such a link used to be rejected as an empty playlist.
 */
async function fetchSingleVideoViaYtDlp(url) {
  const status = getYtDlpStatus();
  if (!status.installed) return { success: false, reason: 'yt-dlp-not-installed' };

  const run = await runYtDlp([
    // The single video's own json, not a whole playlist's: this is only ever
    // asked for one video.
    '--dump-single-json', '--no-warnings', '--no-config', '--ignore-config', '--socket-timeout', '20', url
  ], { timeoutMs: 90000 });

  if (!run.ok) {
    return {
      success: false,
      reason: run.reason === 'unsupported-url' ? 'yt-dlp-unsupported-url' : run.reason,
      message: (run.stderr || '').trim().split('\n').slice(-1)[0] || null
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(run.stdout);
  } catch (error) {
    return { success: false, reason: 'yt-dlp-invalid-json', message: error.message };
  }

  // Not a single video after all - a channel, an album, a list of them. The
  // caller sends those down the playlist path instead.
  if (parsed?._type && parsed._type !== 'video' && parsed._type !== 'url') {
    return { success: false, reason: 'yt-dlp-not-a-video' };
  }

  // A stream that is still running cannot be played: it has no length and
  // only ever offers HLS, which Chromium does not open.
  if (liveStateOf(parsed) === 'live') {
    return { success: false, reason: 'live-in-progress' };
  }

  const track = normalizeVideoEntry(parsed);
  if (!track) return { success: false, reason: 'yt-dlp-empty-playlist' };

  const channel = parsed?.channel || parsed?.uploader || null;

  return {
    success: true,
    data: {
      name: parsed?.title || null,
      owner: channel,
      cover: track.cover,
      description: channel ? `Imported from ${channel} via yt-dlp` : 'Imported via yt-dlp',
      tracks: [track],
      fetchedTrackCount: 1,
      trackTotal: 1,
      tracksTruncated: false,
      sourceTrackLimit: null,
      via: 'yt-dlp'
    }
  };
}

/**
 * yt-dlp playlist metadata via `yt-dlp --flat-playlist -J <url>`.
 * Works for the sources yt-dlp actually supports (YouTube playlists,
 * SoundCloud sets, Bandcamp, ...). It does NOT support Spotify, which is
 * reported as `unsupported-url` so callers can fall back explicitly.
 */
async function fetchPlaylistViaYtDlp(url) {
  // A single video is not a playlist. yt-dlp's flat playlist returns no
  // entries for one, so it has to be asked for the video itself.
  if (!isPlaylistUrl(url)) {
    const single = await fetchSingleVideoViaYtDlp(url);
    // A channel or an album is not a single video either: it is a list, and
    // the list is what the user asked for.
    if (single.reason !== 'yt-dlp-not-a-video') return single;
  }

  const status = getYtDlpStatus();
  if (!status.installed) return { success: false, reason: 'yt-dlp-not-installed' };

  const run = await runYtDlp([
    '--flat-playlist', '-J', '--no-warnings', '--no-config', '--ignore-config', '--socket-timeout', '20', url
  ], { timeoutMs: 90000 });

  if (!run.ok) {
    return {
      success: false,
      reason: run.reason === 'unsupported-url' ? 'yt-dlp-unsupported-url' : run.reason,
      message: (run.stderr || '').trim().split('\n').slice(-1)[0] || null
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(run.stdout);
  } catch (error) {
    return { success: false, reason: 'yt-dlp-invalid-json', message: error.message };
  }

  const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
  if (entries.length === 0) return { success: false, reason: 'yt-dlp-empty-playlist' };

  const tracks = entries
    .map((entry, index) => normalizeYtDlpEntry(entry, index))
    .filter(Boolean);

  return {
    success: true,
    data: {
      name: parsed?.title || null,
      owner: parsed?.channel || parsed?.uploader || null,
      cover: entries.find(entry => Array.isArray(entry?.thumbnails) && entry.thumbnails.length)?.thumbnails?.at(-1)?.url,
      description: parsed?.channel ? `Imported from ${parsed.channel} via yt-dlp` : 'Imported via yt-dlp',
      tracks,
      fetchedTrackCount: tracks.length,
      trackTotal: entries.length,
      tracksTruncated: false,
      sourceTrackLimit: null,
      via: 'yt-dlp'
    }
  };
}

function normalizeYtDlpEntry(entry, index) {
  const title = entry?.title;
  if (!title) return null;
  const uploader = entry?.uploader || entry?.channel || entry?.artist || '';
  const duration = Number(entry?.duration) || 0;

  return {
    // Shared with the live search parser so the same video always gets the
    // same id, whichever route found it.
    id: ytDlpTrackId(entry, index),
    // Keep the upstream title intact: YouTube titles already carry
    // "Artist - Song", and the stream resolver matches on it.
    title: String(title),
    artist: String(uploader) || 'Unknown Artist',
    album: entry?.album || undefined,
    duration,
    cover: Array.isArray(entry?.thumbnails) && entry.thumbnails.length ? entry.thumbnails.at(-1)?.url : undefined,
    sourcePageUrl: entry?.url || entry?.webpage_url || undefined,
    // No stream URL yet: the player resolves a playable stream on demand.
    audioUrl: undefined,
    requiresFullAudio: true,
    lyrics: []
  };
}

module.exports = {
  fetchPlaylistViaSpotifyWebApi,
  fetchPlaylistViaYtDlp,
  fetchSingleVideoViaYtDlp,
  extractSpotifyPlaylistId,
  isPlaylistUrl,
  liveStateOf,
  normalizeVideoEntry,
  normalizeWebApiTrack
};

// Run: node electron/playlistSources.js
if (require.main === module) {
  const assert = require('node:assert');

  // A playlist link and a video link are told apart before anything is
  // fetched: the two take different paths.
  assert.strictEqual(isPlaylistUrl('https://www.youtube.com/playlist?list=PL123'), true);
  assert.strictEqual(isPlaylistUrl('https://www.youtube.com/watch?v=abc&list=PL123'), false,
    'a video that sits in a playlist is still one video');
  assert.strictEqual(isPlaylistUrl('https://youtu.be/abc'), false);
  assert.strictEqual(isPlaylistUrl('https://www.youtube.com/watch?v=abc'), false);
  assert.strictEqual(isPlaylistUrl('https://www.youtube.com/live/abc'), false,
    'a live stream is one video, not a playlist');
  assert.strictEqual(isPlaylistUrl('https://www.youtube.com/live/abc?si=tracking'), false);
  assert.strictEqual(isPlaylistUrl('https://www.youtube.com/shorts/abc'), false);
  assert.strictEqual(isPlaylistUrl('https://soundcloud.com/artist/sets/weekly'), true);
  assert.strictEqual(isPlaylistUrl('https://artist.bandcamp.com/album/something'), true);
  assert.strictEqual(isPlaylistUrl('https://artist.bandcamp.com/track/something'), false);

  // A stream that is running, a recording of one, and an ordinary video are
  // three different things.
  assert.strictEqual(liveStateOf({ is_live: true, live_status: 'is_live' }), 'live');
  assert.strictEqual(liveStateOf({ live_status: 'is_upcoming' }), 'live');
  assert.strictEqual(liveStateOf({ was_live: true, live_status: 'was_live' }), 'recording');
  assert.strictEqual(liveStateOf({ is_live: false, live_status: 'not_live' }), 'normal');
  assert.strictEqual(liveStateOf(null), 'normal');

  // The duration of a recording is kept: the player needs the real length.
  const recording = normalizeVideoEntry({
    id: 'VJc8Nhc89rM',
    ie_key: 'Youtube',
    title: 'winter nights',
    uploader: 'dreamscape',
    duration: 10965,
    webpage_url: 'https://www.youtube.com/watch?v=VJc8Nhc89rM',
    thumbnails: [{ url: 'https://img/1.jpg' }, { url: 'https://img/2.jpg' }]
  });
  assert.strictEqual(recording.id, 'yt:VJc8Nhc89rM', 'the id matches the other producers');
  assert.strictEqual(recording.duration, 10965, 'a three hour recording keeps its length');
  assert.strictEqual(recording.artist, 'dreamscape');
  assert.strictEqual(recording.cover, 'https://img/2.jpg', 'the largest thumbnail is the one to use');
  assert.strictEqual(recording.requiresFullAudio, true, 'the player resolves the audio on demand');
  assert.strictEqual(recording.audioUrl, undefined, 'no stream URL is baked in');
  assert.strictEqual(normalizeVideoEntry({}), null, 'a video without a title is not a track');

  // Web API track durations arrive in milliseconds and are stored in seconds.
  const webTrack = normalizeWebApiTrack({
    id: 'abc123',
    uri: 'spotify:track:abc123',
    name: 'Test Song',
    artists: [{ name: 'Test Artist' }],
    album: { name: 'Test Album', images: [{ url: 'https://img/64.jpg', width: 64 }, { url: 'https://img/640.jpg', width: 640 }] },
    duration_ms: 210400,
    preview_url: null
  });
  assert.strictEqual(webTrack.duration, 210, 'duration_ms is converted to whole seconds');
  assert.strictEqual(webTrack.cover, 'https://img/640.jpg', 'largest album art is picked');

  console.log('playlistSources ok');
}
