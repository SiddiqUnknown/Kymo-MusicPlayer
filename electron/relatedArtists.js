// Turning "who has this listener actually been playing" into seeds that are
// worth searching.
//
// The listen history is not made of artists. It is made of whatever the search
// happened to return: lyric channels ("Find Your Lyrics"), repost channels
// ("Jalão Tetha Sujud" posting slowed versions), compilation channels ("Hour
// Hits"). Searching those produces more of the same, so the feed fills up with
// things that are not songs at all.
//
// Deezer is used here because it needs no API key and answers the only question
// this feature actually has: is this string an artist, and who else is in the
// same neighbourhood? Its /search/artist and /artist/{id}/related endpoints are
// public and keyless.
//
// Nothing here is required for the feed to work. Every function degrades to null
// or an empty list rather than throwing, so a Deezer outage costs discovery of
// similar artists and nothing else - the seed artists themselves are still
// searched directly.

const { cleanArtist } = require('./titleMatch.js');

const API_BASE = 'https://api.deezer.com';
const REQUEST_TIMEOUT_MS = 8000;

// Deezer allows roughly 50 requests a minute without a key. Serialising with a
// gap keeps a burst of seeds from tripping that.
const MIN_INTERVAL_MS = 600;

// An artist and its neighbourhood do not change weekly, and this is called
// every time the home view is built, so a week-long cache costs nothing.
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const USER_AGENT = 'SiddTify/1.0 (local Electron music player)';

// How many neighbours to ask for per seed artist. The feed budget is 6 seeds in
// total, so this is deliberately small: enough to widen the feed, not enough to
// spend the whole budget on one artist's circle.
const RELATED_LIMIT = 3;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const artistCache = new Map();
const relatedCache = new Map();
let lastRequestAt = 0;
let queue = Promise.resolve();

/** Serialised and spaced, so parallel seeds cannot burst past the rate limit. */
function schedule(run) {
  const task = queue.then(async () => {
    const sinceLast = Date.now() - lastRequestAt;
    if (sinceLast < MIN_INTERVAL_MS) await sleep(MIN_INTERVAL_MS - sinceLast);
    lastRequestAt = Date.now();
    return run();
  });
  queue = task.then(() => undefined, () => undefined);
  return task;
}

async function requestJson(url) {
  const response = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  if (!response.ok) return null;
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function readCache(store, key) {
  const hit = store.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at >= CACHE_TTL_MS) {
    store.delete(key);
    return null;
  }
  return hit.value;
}

function writeCache(store, key, value) {
  store.set(key, { at: Date.now(), value });
  return value;
}

/** The comparable form of an artist name: no punctuation, no case, no runs of space. */
const artistKey = (name) => cleanArtist(String(name || '')).toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Whether a Deezer result is actually the artist that was asked for.
 *
 * The name check is the whole point. Deezer answers a garbage query with its
 * closest real artist rather than nothing: "Hour Hits" returns "Nourith", which
 * would have sent the feed looking for an artist nobody in the history has ever
 * heard of. Containment covers the reverse too, so a stored
 * "Lil Peep, rainy bear" still resolves to "Lil Peep".
 */
function isSameArtist(query, result) {
  const a = artistKey(query);
  const b = artistKey(result);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.includes(b) || b.includes(a)) return true;
  const head = a.split(' ')[0];
  return head.length >= 4 && head === b.split(' ')[0];
}

/**
 * The Deezer id for an artist name, or null when it is not one.
 *
 * Never throws: a Deezer outage resolves to null, which the caller reads as
 * "unknown artist" and simply skips.
 */
async function findArtist(name) {
  const query = artistKey(name);
  if (!query) return null;

  const cached = readCache(artistCache, query);
  if (cached !== null) return cached;

  const payload = await schedule(() =>
    requestJson(`${API_BASE}/search/artist?q=${encodeURIComponent(String(name).trim())}&limit=5`)
  ).catch(() => null);

  const top = payload?.data?.[0];
  const found = top && isSameArtist(name, top.name)
    ? { id: String(top.id), name: String(top.name) }
    : null;

  return writeCache(artistCache, query, found);
}

/**
 * Artists in the same neighbourhood as this one.
 *
 * Never throws. Empty when Deezer is unreachable or has nothing to offer, in
 * which case the feed simply has fewer seeds.
 */
async function relatedArtists(id, limit = 3) {
  const key = String(id);
  if (!key) return [];

  const cached = readCache(relatedCache, key);
  if (cached !== null) return cached.slice(0, limit);

  const payload = await schedule(() => requestJson(`${API_BASE}/artist/${encodeURIComponent(key)}/related`))
    .catch(() => null);

  const names = (payload?.data || [])
    .filter((entry) => entry?.name)
    .map((entry) => String(entry.name));

  writeCache(relatedCache, key, names);
  return names.slice(0, limit);
}

module.exports = { findArtist, relatedArtists, isSameArtist, artistKey, CACHE_TTL_MS, RELATED_LIMIT };

// Run: node electron/relatedArtists.js
if (require.main === module) {
  const assert = require('node:assert');

  // The exact match, the containment in both directions, and the case and
  // punctuation differences the history actually contains.
  assert.strictEqual(isSameArtist('Hindia', 'hindia'), true, 'case must not matter');
  assert.strictEqual(isSameArtist('Daun Jatuh', 'Daun Jatuh'), true);
  assert.strictEqual(isSameArtist('.Feast', '.Feast'), true, 'a leading dot must survive');
  assert.strictEqual(isSameArtist('Lil Peep, rainy bear', 'Lil Peep'), true,
    'a longer stored name still resolves to its artist');

  // The failure this function exists to prevent: Deezer answering a channel name
  // with an unrelated real artist.
  assert.strictEqual(isSameArtist('Hour Hits', 'Nourith'), false,
    'an unrelated artist returned for a channel name must be rejected');
  assert.strictEqual(isSameArtist('Find Your Lyrics', 'Bartholomew'), false,
    'a lyric channel must not latch onto an unrelated artist');
  assert.strictEqual(isSameArtist('', 'Hindia'), false);
  assert.strictEqual(isSameArtist('Hindia', ''), false);
  // Note the other half of the Find Your Lyrics case: Deezer returns nothing at
  // all for it, so findArtist resolves to null and the seed is skipped. That is
  // findArtist's job, not isSameArtist's, which only guards the mismatch.

  artistKey('  The   1975 ') === artistKey('the 1975')
    ? assert.ok(true, 'whitespace and case must collapse')
    : assert.fail('artistKey must collapse whitespace and case');

  console.log('relatedArtists ok');
}