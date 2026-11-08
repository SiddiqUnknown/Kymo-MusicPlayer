// Trending music from public Invidious instances.
//
// These instances come and go, so the list is tried in order and the first one
// that answers wins. Results are cached briefly: the home view refetches
// whenever it mounts, and hammering volunteer-run servers on every visit is how
// you get an instance blocked for everyone.
//
// ponytail: fixed instance list and a flat TTL cache. Add the api/v1/instances
// endpoint if this ever needs to run without a source edit.

const INSTANCES = [
  'https://invidious.f5.si',
  'https://inv.nadeko.net',
  'https://invidious.nerdvpn.de'
];

const TRENDING_LIMIT = 12;
const REQUEST_TIMEOUT_MS = 10000;
const CACHE_TTL_MS = 5 * 60 * 1000;
const USER_AGENT = 'SiddTify/1.0 (Electron desktop app)';

let cache = null;

// "Artist - Title" from the channel name reads better as just the title.
function splitArtistPrefix(title, artist) {
  const text = String(title || '');
  if (!artist || text.length <= artist.length) return text;
  const prefix = `${artist} - `;
  return text.toLowerCase().startsWith(prefix.toLowerCase()) ? text.slice(prefix.length).trim() : text;
}

// Invidious proxies its own /vi/ thumbnails, and those URLs are the first thing
// to break. The YouTube CDN path for a video id is stable and always resolves.
// mqdefault matches searchService.js: a home card is nowhere near 480px wide, and
// the bytes saved are spent on the image list instead.
const thumbnailUrl = (videoId) => `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;

// Instances ignore type=music often enough that live streams, gaming and
// reaction uploads land in the list anyway.
const OFF_TOPIC = /\b(live|stream|streaming|valorant|fortnite|gameplay|reaction|irl)\b/i;

// Same shape searchService produces, so the player and its queue treat a
// trending card exactly like a search result.
function normalizeVideo(video) {
  const videoId = typeof video?.videoId === 'string' ? video.videoId.trim() : '';
  const title = typeof video?.title === 'string' ? video.title.trim() : '';
  const duration = Number(video?.lengthSeconds);
  // A live stream has no fixed length to play through, and a music upload
  // without one is an index gap, not a track.
  // Invidious marks ongoing live with liveNow, upcoming premieres with upcoming.
  if (!videoId || !title
    || video?.type === 'live'
    || video?.liveNow === true
    || video?.upcoming === true
    || !Number.isFinite(duration)
    || duration <= 0) {
    return null;
  }
  if (OFF_TOPIC.test(title)) return null;

  const artist = typeof video?.author === 'string' ? video.author.trim() : '';

  return {
    id: `yt:${videoId}`,
    title: splitArtistPrefix(title, artist),
    artist: artist || 'Unknown Artist',
    duration,
    cover: thumbnailUrl(videoId),
    sourcePageUrl: `https://www.youtube.com/watch?v=${videoId}`,
    // No stream URL yet: the player resolves this exact video on demand.
    requiresFullAudio: true,
    previewOnly: false,
    lyrics: []
  };
}

function parseTrendingPayload(payload) {
  const videos = Array.isArray(payload) ? payload : [];
  const results = [];
  const seen = new Set();

  for (const video of videos) {
    const song = normalizeVideo(video);
    if (!song || seen.has(song.id)) continue;
    seen.add(song.id);
    results.push(song);
    if (results.length === TRENDING_LIMIT) break;
  }

  return results;
}

async function requestJson(instance, path) {
  const response = await fetch(`${instance}${path}`, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

// Trending first; when an instance answers with nothing playable, fall back to a
// plain "top hits" search on the same instance. Several instances serve general
// trending regardless of type=music, which the filters above then empty out.
async function fetchFromInstance(instance) {
  const trending = parseTrendingPayload(await requestJson(instance, '/api/v1/trending?type=music'));
  if (trending.length > 0) return trending;

  const query = encodeURIComponent('top hits music official audio');
  return parseTrendingPayload(await requestJson(instance, `/api/v1/search?q=${query}&type=video`));
}

/**
 * Resolves to { success: true, data: { results } } or
 * { success: false, reason, message }. Never throws, so the view always has a
 * state to render.
 */
async function fetchTrendingMusic() {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) {
    return { success: true, data: { results: cache.results } };
  }

  const errors = [];
  for (const instance of INSTANCES) {
    try {
      const results = await fetchFromInstance(instance);
      if (results.length === 0) {
        errors.push(`${instance}: empty`);
        continue;
      }
      cache = { at: Date.now(), results };
      return { success: true, data: { results, instance } };
    } catch (error) {
      errors.push(`${instance}: ${error?.message || error}`);
    }
  }

  return { success: false, reason: 'trending-unavailable', message: errors.join(' | ') };
}

module.exports = { fetchTrendingMusic, parseTrendingPayload };

// Run: node electron/trendingService.js
if (require.main === module) {
  const assert = require('node:assert');
  const parsed = parseTrendingPayload([
    { videoId: 'abc', title: 'Artist - Song', author: 'Artist', type: 'video', lengthSeconds: 200 },
    { videoId: 'live1', title: 'Stream', type: 'live', lengthSeconds: 0 },
    { videoId: 'live2', title: 'Stream', type: 'video', lengthSeconds: 0, liveNow: true },
    { videoId: 'up1', title: 'Premiere', type: 'video', lengthSeconds: 0, upcoming: true },
    { videoId: 'fort1', title: 'FORTNITE championship', author: 'a', lengthSeconds: 900 },
    { videoId: 'long1', title: 'Vlog', author: 'a' },
    { title: 'No id', lengthSeconds: 200 },
    { videoId: 'abc', title: 'Duplicate', author: 'Artist', lengthSeconds: 200 }
  ]);
  assert.deepStrictEqual(parsed.map(song => song.id), ['yt:abc']);
  assert.strictEqual(parsed[0].title, 'Song');
  assert.strictEqual(parsed[0].cover, 'https://i.ytimg.com/vi/abc/mqdefault.jpg');
  assert.strictEqual(parsed[0].sourcePageUrl, 'https://www.youtube.com/watch?v=abc');
  assert.strictEqual(parsed[0].requiresFullAudio, true);
  console.log('trendingService ok');
}