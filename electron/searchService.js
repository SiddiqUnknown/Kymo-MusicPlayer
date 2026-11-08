// Song search over plain HTTPS, in the main process.
//
// There is no HTTP server and no CORS to dodge: the renderer reaches this file
// over IPC, and everything below runs in Node, so a browser-only search API
// would add nothing. Invidious and yt-dlp both search the same YouTube index, so
// they are raced and the first usable answer wins:
//
//   1. Invidious, all instances raced at once. Fast when one is healthy, and it
//      returns slowed, reverb and nightcore uploads - but it is volunteer-run
//      infrastructure that goes down without notice.
//   2. yt-dlp `ytsearch`, which needs nothing but the binary this app already
//      shells out to for playback. This is what keeps results on screen when
//      every Invidious instance is dead.
//   3. iTunes, last. Always reachable, but official releases only.
//
// ponytail: fixed instance list. Add the Invidious api/v1/instances endpoint if
// this ever needs to run without a source edit.

// Public Invidious instances rot: invidious.f5.si leads because it is the one
// that still answers /api/v1/search; the others are backups.
const INVIDIOUS_INSTANCES = [
  'https://invidious.f5.si',
  'https://inv.hostux.net',
  'https://invidious.nerdvpn.de'
];
const ITUNES_SEARCH = 'https://itunes.apple.com/search';
const { runYtDlp } = require('./ytDlp.js');

const SEARCH_LIMIT = 8;
const REQUEST_TIMEOUT_MS = 8000;
const USER_AGENT = 'SiddTify/1.0 (Electron desktop app)';
// Search results are stable for minutes. Repeating a query - backspacing over a
// word, re-running a remembered search - must not spawn another yt-dlp run.
const SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;
const SEARCH_CACHE_LIMIT = 50;

/**
 * Small TTL/LRU cache. Kept as a factory so the trimming and expiry rules can
 * be checked without touching the network.
 */
function createSearchCache({ ttlMs = SEARCH_CACHE_TTL_MS, limit = SEARCH_CACHE_LIMIT } = {}) {
  const entries = new Map();

  return {
    get(key, now = Date.now()) {
      const entry = entries.get(key);
      if (!entry) return null;
      if (now - entry.at > ttlMs) {
        entries.delete(key);
        return null;
      }
      return entry.value;
    },
    set(key, value, now = Date.now()) {
      // Re-insert so insertion order doubles as recency for the trim below.
      entries.delete(key);
      entries.set(key, { at: now, value });
      while (entries.size > limit) entries.delete(entries.keys().next().value);
      return value;
    },
    get size() {
      return entries.size;
    }
  };
}

const searchCache = createSearchCache();

/**
 * Resolves to the first provider that returns results. The caller aborts the
 * losing provider; a success that arrives after the race is already settled is
 * ignored. When every provider fails, resolves to { success:false, errors }.
 */
function raceFirstSuccess(providers) {
  return new Promise((resolve) => {
    let pending = providers.length;
    const errors = [];
    if (pending === 0) {
      resolve({ success: false, errors });
      return;
    }

    for (const provider of providers) {
      Promise.resolve(provider)
        .then((result) => {
          if (result?.success) {
            resolve(result);
            return;
          }
          errors.push(...(result?.errors || [result?.reason || 'failed']));
        })
        .catch((error) => errors.push(String(error?.message || error)))
        .finally(() => {
          pending -= 1;
          if (pending === 0) resolve({ success: false, errors });
        });
    }
  });
}

// "Artist - Title" from the channel name reads better as just the title.
function splitArtistPrefix(title, artist) {
  const text = String(title || '');
  if (!artist || text.length <= artist.length) return text;
  const prefix = `${artist} - `;
  return text.toLowerCase().startsWith(prefix.toLowerCase()) ? text.slice(prefix.length).trim() : text;
}

// Invidious proxies its own /vi/ thumbnails and those URLs are the first thing
// to break. The YouTube CDN path for a video id is stable and always resolves.
//
// mqdefault (320x180) rather than hqdefault (480x360): same letterboxing, same
// aspect, a third of the bytes. The largest this app draws a song cover is a
// 150px playlist card, and the ambient backdrop blurs whatever it is given to
// 100px, so the extra pixels were never visible.
const thumbnailUrl = (videoId) => `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;

const cleanQuery = (query) => String(query || '').replace(/\s+/g, ' ').trim().slice(0, 200);

// Same shape trendingService produces, so the player and its queue treat a
// search hit exactly like a trending card.
function normalizeVideo(video) {
  const videoId = typeof video?.videoId === 'string' ? video.videoId.trim() : '';
  const title = typeof video?.title === 'string' ? video.title.trim() : '';
  // A live broadcast has no fixed length to play through.
  // Invidious marks ongoing live with liveNow, upcoming premieres with upcoming.
  // Also skip items with no known length (lengthSeconds === 0).
  if (!videoId || !title
    || video?.type === 'live'
    || video?.liveNow === true
    || video?.upcoming === true
    || !Number.isFinite(Number(video?.lengthSeconds))
    || Number(video?.lengthSeconds) <= 0) {
    return null;
  }

  const artist = typeof video?.author === 'string' ? video.author.trim() : '';

  return {
    id: `yt:${videoId}`,
    title: splitArtistPrefix(title, artist),
    artist: artist || 'Unknown Artist',
    duration: Number(video?.lengthSeconds),
    cover: thumbnailUrl(videoId),
    sourcePageUrl: `https://www.youtube.com/watch?v=${videoId}`,
    // No stream URL yet: the player resolves this exact video on demand, and
    // that resolution is where yt-dlp is finally allowed to run.
    requiresFullAudio: true,
    previewOnly: false,
    lyrics: []
  };
}

function parseInvidiousPayload(payload) {
  const videos = Array.isArray(payload) ? payload : [];
  const results = [];
  const seen = new Set();

  for (const video of videos) {
    const song = normalizeVideo(video);
    if (!song || seen.has(song.id)) continue;
    seen.add(song.id);
    results.push(song);
    if (results.length === SEARCH_LIMIT) break;
  }

  return results;
}

// iTunes is the fallback, and it is the only source that has no YouTube video.
// Its 30-second clip is a fallback, never the thing that plays: with
// requiresFullAudio the player asks the resolver for the real track first, and
// only loads the preview if no full-length source turned up.
// sourcePageUrl stays empty on purpose. The resolver treats it as "the video we
// already know" and hands it straight to yt-dlp, so putting the m4a there made
// yt-dlp try to extract the preview instead of running the title search. With no
// sourcePageUrl it falls through to buildSearchQueries (ytsearch on title +
// artist) and then the Invidious/Piped chains.
function normalizeItunesTrack(track) {
  const title = String(track?.trackName || '').trim();
  const artist = String(track?.artistName || '').trim();
  const previewUrl = String(track?.previewUrl || '').trim();
  if (!title || !artist || !previewUrl) return null;

  return {
    id: `itunes:${track?.trackId || title}`,
    title,
    artist,
    // trackTimeMillis gives the resolver a real length to score candidates
    // against, so the 30s clip is not mistaken for the full track.
    duration: Math.round((Number(track?.trackTimeMillis) || 0) / 1000),
    // iTunes only returns 100px art; the 300px variant is the same URL with
    // the size swapped.
    cover: String(track?.artworkUrl100 || '').replace('100x100', '300x300') || undefined,
    sourcePageUrl: undefined,
    audioUrl: previewUrl,
    requiresFullAudio: true,
    previewOnly: true,
    lyrics: []
  };
}

// --flat-playlist keeps this to one request per entry; the fields below are all
// it reports, and they are the same ones normalizeVideo reads off Invidious, so
// both producers produce identical songs.
function normalizeYtDlpEntry(entry) {
  const videoId = String(entry?.id || '').trim();
  const title = String(entry?.title || '').trim();
  // Skip live streams and upcoming premieres; they have no fixed length.
  // Also skip entries without a valid duration.
  const ls = String(entry?.live_status || '').toLowerCase();
  const dur = Number(entry?.duration);
  if (!videoId || !title || ls === 'is_live' || ls === 'is_upcoming'
    || !Number.isFinite(dur) || dur <= 0) {
    return null;
  }

  const artist = String(entry?.uploader || entry?.channel || '').trim();

  return {
    id: `yt:${videoId}`,
    title: splitArtistPrefix(title, artist),
    artist: artist || 'Unknown Artist',
    duration: dur,
    cover: thumbnailUrl(videoId),
    sourcePageUrl: `https://www.youtube.com/watch?v=${videoId}`,
    requiresFullAudio: true,
    previewOnly: false,
    lyrics: []
  };
}

function parseYtDlpPayload(payload) {
  const entries = Array.isArray(payload?.entries) ? payload.entries : [];
  const results = [];
  const seen = new Set();

  for (const entry of entries) {
    const song = normalizeYtDlpEntry(entry);
    if (!song || seen.has(song.id)) continue;
    seen.add(song.id);
    results.push(song);
    if (results.length === SEARCH_LIMIT) break;
  }

  return results;
}

// Same shape as parseInvidiousPayload, so a yt-dlp hit is indistinguishable
// from an Invidious one downstream: same id, cover, sourcePageUrl and the
// requiresFullAudio flag that sends the video straight to yt-dlp at play time.
async function searchViaYtDlp(query, signal) {
  const run = await runYtDlp([
    '--no-warnings', '--no-playlist', '--no-config', '--ignore-config',
    '--flat-playlist', '-J', `ytsearch${SEARCH_LIMIT}:${query}`
  ], { timeoutMs: 30000, signal });

  if (!run.ok) return { success: false, reason: `yt-dlp:${run.reason}` };

  try {
    const results = parseYtDlpPayload(JSON.parse(run.stdout));
    if (results.length > 0) return { success: true, instance: 'yt-dlp', results };
  } catch (error) {
    console.warn('[Search] yt-dlp JSON parse failed:', error.message);
  }
  return { success: false, reason: 'yt-dlp:no-results' };
}

// Every instance at once, first usable answer wins. Waiting for all of them
// made a search pay the slowest dead instance's timeout even though a healthy
// one had already answered, which is how search could sit blank for seconds.
async function searchViaInvidious(query, signal) {
  const encoded = encodeURIComponent(query);
  const controller = new AbortController();
  const abortFromCaller = () => controller.abort();

  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', abortFromCaller, { once: true });
  }

  const errors = [];
  try {
    return await new Promise((resolve) => {
      let pending = INVIDIOUS_INSTANCES.length;
      let settled = false;

      const finish = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };

      for (const instance of INVIDIOUS_INSTANCES) {
        requestJson(instance, `/api/v1/search?q=${encoded}&type=video`, controller.signal)
          .then((payload) => {
            const results = parseInvidiousPayload(payload);
            if (results.length > 0) {
              controller.abort();
              finish({ success: true, instance, results });
              return;
            }
            errors.push(`${instance}: empty`);
          })
          .catch((error) => {
            errors.push(`${instance}: ${error?.name === 'AbortError' ? 'aborted' : error?.message || error}`);
          })
          .finally(() => {
            pending -= 1;
            if (pending === 0) finish({ success: false, errors });
          });
      }
    });
  } finally {
    signal?.removeEventListener('abort', abortFromCaller);
  }
}

function parseItunesPayload(payload) {  const tracks = Array.isArray(payload?.results) ? payload.results : [];
  const results = [];
  const seen = new Set();

  for (const track of tracks) {
    const song = normalizeItunesTrack(track);
    if (!song || seen.has(song.id)) continue;
    seen.add(song.id);
    results.push(song);
    if (results.length === SEARCH_LIMIT) break;
  }

  return results;
}

async function requestJson(base, path, signal) {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const response = await fetch(`${base}${path}`, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  // A dead instance often answers 200 with an HTML error page. Rejecting it on
  // the header saves reading and parsing a body that cannot be a result list.
  const contentType = String(response.headers.get('content-type') || '');
  if (contentType && !/json/i.test(contentType)) {
    throw new Error(`not-json (${contentType})`);
  }
  return response.json();
}

const failure = (reason, query, message) => ({
  success: false,
  reason,
  message: message || null,
  // Always carry a renderable, empty result set so the UI can show "no
  // results" instead of having to special-case a missing array.
  data: { query: query || '', results: [] }
});

/**
 * Resolves to { success: true, data: { query, results, instance } } or
 * { success: false, reason, message }. Never throws, so the view always has a
 * state to render.
 */
async function searchSongs(query) {
  const cleaned = cleanQuery(query);
  if (!cleaned) return failure('empty-query', cleaned);

  const cacheKey = cleaned.toLowerCase();
  const cached = searchCache.get(cacheKey);
  if (cached) return cached;

  const encoded = encodeURIComponent(cleaned);
  // Invidious and yt-dlp hit the same YouTube index, so there is no quality
  // reason to wait for one before asking the other. Racing them means a search
  // costs the faster provider, not the sum of both.
  const controller = new AbortController();
  const winner = await raceFirstSuccess([
    searchViaInvidious(cleaned, controller.signal),
    searchViaYtDlp(cleaned, controller.signal)
  ]);

  if (winner.success) {
    controller.abort();
    return searchCache.set(cacheKey, {
      success: true,
      data: { query: cleaned, results: winner.results, instance: winner.instance }
    });
  }

  const errors = [...winner.errors];
  // Distinguishes "nothing matched" from "nothing was reachable", which are
  // different problems with different fixes.
  let reachable = false;

  try {
    const payload = await requestJson(ITUNES_SEARCH, `?term=${encoded}&entity=song&limit=${SEARCH_LIMIT * 3}`);
    reachable = true;
    const results = parseItunesPayload(payload);
    if (results.length > 0) {
      return searchCache.set(cacheKey, {
        success: true,
        data: { query: cleaned, results, instance: 'itunes' }
      });
    }
    errors.push('itunes: empty');
  } catch (error) {
    errors.push(`itunes: ${error?.message || error}`);
  }

  return failure(reachable ? 'no-results' : 'search-unavailable', cleaned, errors.join(' | '));
}

module.exports = { searchSongs, parseInvidiousPayload, parseItunesPayload, parseYtDlpPayload, raceFirstSuccess, createSearchCache, SEARCH_LIMIT };

// Run: node electron/searchService.js
if (require.main === module) {
  const assert = require('node:assert');

  assert.deepStrictEqual(
    parseInvidiousPayload([
      { videoId: 'abc', title: 'Artist - Song', author: 'Artist', lengthSeconds: 200 },
      { videoId: 'live1', title: 'Stream', type: 'live', lengthSeconds: 0 },
      { title: 'No id', lengthSeconds: 200 },
      { videoId: 'abc', title: 'Duplicate', author: 'Artist', lengthSeconds: 200 }
    ]).map(song => song.id),
    ['yt:abc']
  );

  const [song] = parseInvidiousPayload([{ videoId: 'abc', title: 'Artist - Song', author: 'Artist', lengthSeconds: 200 }]);
  assert.strictEqual(song.title, 'Song');
  assert.strictEqual(song.cover, 'https://i.ytimg.com/vi/abc/mqdefault.jpg');
  assert.strictEqual(song.sourcePageUrl, 'https://www.youtube.com/watch?v=abc');
  assert.strictEqual(song.requiresFullAudio, true);
  assert.strictEqual(song.previewOnly, false);

  const [preview] = parseItunesPayload({
    results: [
      { trackId: 7, trackName: 'Song', artistName: 'Artist', artworkUrl100: 'https://a/100x100bb.jpg', previewUrl: 'https://a/p.m4a', trackTimeMillis: 210000 },
      { trackName: 'No preview', artistName: 'Artist' }
    ]
  });
  assert.strictEqual(preview.id, 'itunes:7');
  assert.strictEqual(preview.cover, 'https://a/300x300bb.jpg');
  assert.strictEqual(preview.audioUrl, 'https://a/p.m4a');
  assert.strictEqual(preview.previewOnly, true);
  // The m4a must not be handed to the resolver as "the video we already know",
  // or yt-dlp extracts the 30s clip instead of searching for the full track.
  assert.strictEqual(preview.sourcePageUrl, undefined);
  assert.strictEqual(preview.requiresFullAudio, true);
  assert.strictEqual(preview.duration, 210);

  // Invidious: filter liveNow, upcoming, and zero-length entries
  assert.deepStrictEqual(
    parseInvidiousPayload([
      { videoId: 'live1', title: 'Stream', author: 'A', lengthSeconds: 0, type: 'live' },
      { videoId: 'live2', title: 'Stream', author: 'A', lengthSeconds: 0, liveNow: true },
      { videoId: 'up1', title: 'Premiere', author: 'A', lengthSeconds: 0, upcoming: true },
      { videoId: 'ok', title: 'Artist - Song', author: 'Artist', lengthSeconds: 200 }
    ]).map(song => song.id),
    ['yt:ok']
  );

  // A yt-dlp hit has to be indistinguishable from an Invidious one.
  const [ytdlpSong] = parseYtDlpPayload({
    entries: [
      { id: 'xyz789', title: 'Artist - Song (slowed + reverb)', uploader: 'Artist', duration: 269 },
      { id: 'live1', title: 'Stream', uploader: 'A', live_status: 'is_live' },
      { id: 'up1', title: 'Premiere', uploader: 'A', live_status: 'is_upcoming', duration: 300 },
      { title: 'No id', uploader: 'A' }
    ]
  });
  assert.strictEqual(ytdlpSong.id, 'yt:xyz789');
  assert.strictEqual(ytdlpSong.title, 'Song (slowed + reverb)');
  assert.strictEqual(ytdlpSong.cover, 'https://i.ytimg.com/vi/xyz789/mqdefault.jpg');
  assert.strictEqual(ytdlpSong.sourcePageUrl, 'https://www.youtube.com/watch?v=xyz789');
  assert.strictEqual(ytdlpSong.requiresFullAudio, true);
  assert.strictEqual(ytdlpSong.previewOnly, false);
  assert.strictEqual(ytdlpSong.duration, 269);

  // A provider that answers first must win without waiting for the slow one.
  const deferred = () => {
    let resolve;
    const promise = new Promise((settle) => { resolve = settle; });
    return { promise, resolve };
  };

  (async () => {
    const slow = deferred();
    const fast = deferred();
    const race = raceFirstSuccess([slow.promise, fast.promise]);
    fast.resolve({ success: true, instance: 'fast', results: [{ id: 'f' }] });
    assert.strictEqual((await race).instance, 'fast');
    slow.resolve({ success: true, instance: 'slow' });

    // Every provider failing is a failure, not a hang and not a partial answer.
    const failed = await raceFirstSuccess([
      Promise.resolve({ success: false, errors: ['invidious:down'] }),
      Promise.reject(new Error('yt-dlp:exit-1'))
    ]);
    assert.strictEqual(failed.success, false);
    assert.deepStrictEqual(failed.errors, ['invidious:down', 'yt-dlp:exit-1']);

    // Cached results are reused for the TTL and dropped afterwards. The oldest
    // entry goes first once the cap is reached.
    const cache = createSearchCache({ ttlMs: 100, limit: 2 });
    cache.set('q', { success: true }, 0);
    assert.deepStrictEqual(cache.get('q', 50), { success: true });
    assert.strictEqual(cache.get('q', 101), null);
    cache.set('a', 1, 0);
    cache.set('b', 2, 0);
    cache.set('c', 3, 0);
    assert.strictEqual(cache.get('a', 0), null);
    assert.strictEqual(cache.size, 2);

    console.log('searchService ok');
  })().catch((error) => {
    console.error('searchService FAILED:', error.message);
    process.exitCode = 1;
  });
}