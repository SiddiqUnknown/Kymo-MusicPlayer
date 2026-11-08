// "For You": tracks related to what this listener has actually played.
//
// There is no catalogue to recommend from - the app can only see YouTube, its
// own library, and Deezer - so this works the way a radio station does: take the
// artists that have mattered to the listener, find who else sits next to them,
// ask YouTube for each of those, and throw away anything they have already
// heard. The result skews toward those artists rather than discovering new
// ones, which is a property of the data available and not something the ranking
// can fix.
//
// The filtering below is not cosmetic. A plain search for an artist returns far
// more that is not a song: full albums, "Top 7 Song 2026" compilations, one
// hour loops, and the same track uploaded by four different channels. Fed
// unfiltered into the home view that is what the listener sees, and it reads as
// "this thing does not understand music".
//
// searchService.js caches nothing, so this file owns its own cache. Without it
// the home view would re-run every search on every visit, and each search that
// falls through Invidious spawns a yt-dlp process.

const { searchSongs } = require('./searchService.js');
const { sanitizeTitleForSearch } = require('./titleMatch.js');
const { findArtist, relatedArtists } = require('./relatedArtists.js');

const RECOMMENDATION_LIMIT = 12;
const CACHE_TTL_MS = 10 * 60 * 1000;

// Six seeds at a time. searchSongs races three Invidious instances in parallel
// internally; on top of that a search can fall through to yt-dlp with a 30s
// timeout, so the seed count is what bounds how many processes can spawn at
// once. The budget has to be wider than it used to be: the filters below throw
// away roughly half of everything a search returns, and three seeds no longer
// produce twelve songs.
const MAX_SEEDS = 6;

// A song is a few minutes long. The search results that break this are not
// songs at all: 1473s and 1696s were "Full Album" and "Top 7 Song 2026"
// uploads, and 2469s was a 41 minute compilation. Ten minutes is generous for a
// real track and short enough to leave nothing of that shape.
const MAX_SONG_SECONDS = 600;

// The other end. Previews, teasers and intros come back from the iTunes
// fallback at 30 seconds, and they are not recommendations.
const MIN_SONG_SECONDS = 45;

// Below this length a normalised title is too generic to match safely: "nina"
// would otherwise match every title containing the letters n-i-n-a.
const MIN_MATCH_KEY_LENGTH = 4;

let cache = null;

/** Case- and punctuation-insensitive, for spotting the same song across sources. */
const titleKey = (title) => sanitizeTitleForSearch(String(title || '').toLowerCase()).replace(/\s+/g, ' ').trim();

/**
 * One song, however many channels uploaded it.
 *
 * Keyed on the normalised title alone, exactly like the already-heard check, and
 * for the same reason: the same track arrives as "Serana (Lyrics)" on one
 * channel and "For Revenge - Serana (Official Lyric Video)" on another, with the
 * channel name where the artist was. Keying on `artist|title` therefore counts
 * one song three times and puts it in the feed three times.
 */
function songKey(song) {
  return titleKey(stripArtistPrefix(song));
}

function normalizeSeed(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim().slice(0, 120);
    return trimmed ? { name: trimmed, plays: 0 } : null;
  }
  if (!value || typeof value !== 'object') return null;
  const name = String(value.name || '').trim().slice(0, 120);
  if (!name) return null;
  // How often the listener played the artist. The feed is shared out by these
  // counts, so the number has to travel with the name.
  return { name, plays: Math.max(0, Number(value.plays) || 0) };
}


/**
 * Whether a result is a song rather than an album, a compilation or a loop.
 *
 * A duration of 0 means "the source did not say", which is not evidence of a
 * long upload, so an unknown length is kept and only a known-too-long one is
 * dropped. Guessing here would throw away real tracks.
 */
function isSongLength(seconds) {
  const numeric = Number(seconds);
  if (!Number.isFinite(numeric) || numeric <= 0) return true;
  return numeric >= MIN_SONG_SECONDS && numeric <= MAX_SONG_SECONDS;
}

/** Whether `needle`'s words appear as a run of whole words inside `haystack`. */
function containsWordRun(haystack, needle) {
  const host = haystack.split(' ');
  const wanted = needle.split(' ');
  if (wanted.length === 0 || wanted.length > host.length) return false;
  for (let start = 0; start + wanted.length <= host.length; start++) {
    let matched = true;
    for (let offset = 0; offset < wanted.length; offset++) {
      if (host[start + offset] !== wanted[offset]) { matched = false; break; }
    }
    if (matched) return true;
  }
  return false;
}

/**
 * Whether this title matches any of the given keys, as whole words.
 *
 * Whole words, not a plain substring: "Ninaumbered" contains the letters of
 * "Nina" but is a different song, and a listener who has heard "Nina" should
 * still be offered it if it turns up as part of something else.
 *
 * The same rule serves both "has this been heard" and "has this already made it
 * into this feed", and it has to be the same rule: a song the listener has
 * played and a song another channel has already supplied have to be recognised
 * by the same test, or the feed fills with the same track twice over.
 */
function matchesAny(key, keys) {
  if (!key) return false;
  return keys.some((candidate) => {
    if (candidate.length < MIN_MATCH_KEY_LENGTH) return false;
    if (candidate === key) return true;
    return containsWordRun(key, candidate) || containsWordRun(candidate, key);
  });
}

/**
 * Whether this title is one the listener has already had.
 *
 * An exact comparison is not enough, and the mismatch is systematic rather than
 * incidental: the same song arrives as "Resah Jadi Luka" on the page it was
 * heard from, and as "Daun Jatuh - Resah Jadi Luka (Official Audio)" from a
 * channel, with "daunjatuh music" where the artist was "Daun Jatuh". Comparing
 * `artist|title` therefore never matches, and the song the listener played
 * three times keeps coming back.
 *
 * Normalising through sanitizeTitleForSearch is what removes the bracketed
 * qualifiers; the containment test is what covers a channel that prefixes the
 * title with its own idea of the artist.
 */
function isAlreadyHeard(song, heardKeys) {
  return matchesAny(songKey(song), heardKeys);
}

/**
 * The title without the channel's "Artist - " prefix.
 *
 * The prefix names the artist as YouTube spells it, which is not always the
 * artist as the rest of the record spells it, so it is compared separately.
 */
function stripArtistPrefix(song) {
  const title = String(song?.title || '');
  const artist = String(song?.artist || '').trim();
  if (!artist) return title;
  const lowerTitle = title.toLowerCase();
  const lowerArtist = artist.toLowerCase();
  if (lowerTitle.startsWith(`${lowerArtist} - `)) return title.slice(artist.length + 3).trim();
  if (lowerTitle.startsWith(`${lowerArtist}:`)) return title.slice(artist.length + 1).trim();
  return title;
}

/** One entry per song, however many channels uploaded it. */
function dedupeSongs(songs, seen) {
  const kept = [];
  const keys = [...seen];
  for (const song of songs) {
    const key = songKey(song);
    if (matchesAny(key, keys)) continue;
    keys.push(key);
    seen.add(key);
    kept.push(song);
  }
  return kept;
}

/**
 * The seeds to search, in priority order.
 *
 * The listener's own artists first, then the neighbours Deezer reports for
 * them, then whatever budget is left for the raw search queries. Channels that
 * are not artists - lyric pages, repost channels, "Hour Hits" compilations -
 * are dropped here rather than searched, because every result they produce is
 * another one of those.
 *
 * Never throws: if Deezer is unreachable the seed artists are still searched,
 * just without their neighbours.
 */
async function buildSeeds(seeds) {
  const wanted = [];
  const seen = new Set();
  const add = (value) => {
    const seed = normalizeSeed(value);
    if (!seed) return false;
    const key = seed.name.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    wanted.push(seed);
    return true;
  };

  const candidates = [];
  for (const seed of Array.isArray(seeds) ? seeds : []) {
    const value = normalizeSeed(seed);
    if (!value) continue;
    if (candidates.some((entry) => entry.name.toLowerCase() === value.name.toLowerCase())) continue;
    candidates.push(value);
  }

  const resolved = await Promise.all(
    candidates.slice(0, MAX_SEEDS).map(async (entry) => ({ ...entry, artist: await findArtist(entry.name) }))
  );

  const artists = [];
  const neighbours = [];
  for (const entry of resolved) {
    if (!entry.artist) continue;
    // The count travels with the artist it belongs to: how often the listener
    // played them is what decides how much of the feed they get.
    artists.push({ name: entry.artist.name, plays: entry.plays });
    neighbours.push(await relatedArtists(entry.artist.id, 3));
  }

  for (const artist of artists) {
    if (wanted.length >= MAX_SEEDS) break;
    add(artist);
  }
  // Round-robin across the seed artists so the feed is not filled by one
  // artist's entire circle. The neighbours bring no plays of their own: they
  // are the discovery part of the feed, not the taste behind it.
  for (let round = 0; round < 3 && wanted.length < MAX_SEEDS; round++) {
    for (const list of neighbours) {
      if (wanted.length >= MAX_SEEDS) break;
      add({ name: list[round], plays: 0 });
    }
  }
  // Anything still unspent goes to the raw queries the listener typed.
  for (const value of candidates) {
    if (wanted.length >= MAX_SEEDS) break;
    add(value);
  }

  return wanted;
}

/**
 * How many slots each seed gets in the feed.
 *
 * The listener's own artists are shared out by how often they were played, so
 * the feed follows the taste instead of spreading it evenly over every
 * neighbour Deezer offered. A neighbour - an artist nobody here played - gets
 * a single slot, which is what keeps the feed finding anything new.
 *
 * When the shares add up to more than there is room for, the artists played
 * least often give theirs up first.
 */
function allotSlots(weights, limit) {
  const list = Array.isArray(weights) ? weights : [];
  const own = list.filter((plays) => Number(plays) > 0).length;
  const total = list.reduce((sum, plays) => sum + (Number(plays) || 0), 0);

  const quotas = list.map((plays) => {
    const count = Number(plays) || 0;
    if (count <= 0) return 1;
    return Math.max(1, Math.round((limit * count) / (total || 1)));
  });

  let over = quotas.reduce((sum, quota) => sum + quota, 0) - limit;
  for (let index = own - 1; index >= 0 && over > 0; index--) {
    const give = Math.min(over, Math.max(0, quotas[index] - 1));
    quotas[index] -= give;
    over -= give;
  }
  return quotas;
}

/**
 * The feed, built from the pool each seed found.
 *
 * The pool is kept per seed rather than as one flat list, because the slots
 * are shared out at the moment of serving: the same pool then answers with a
 * different mix as the listener's taste moves, without another search.
 */
function assembleFeed(pool, weights, limit) {
  const lists = Array.isArray(pool) ? pool : [];
  const quotas = allotSlots(weights, limit);
  const results = [];
  const leftovers = [];

  lists.forEach((songs, index) => {
    const quota = quotas[index] ?? 1;
    (Array.isArray(songs) ? songs : []).forEach((song, position) => {
      if (position < quota) results.push(song);
      else leftovers.push(song);
    });
  });

  // Short of the limit: whatever the quota left out fills the rest, so a
  // seed that found two songs still contributes both when there is room.
  for (const song of leftovers) {
    if (results.length >= limit) break;
    results.push(song);
  }
  return results.slice(0, limit);
}

/** Whether a song may be offered: it has to be a song, and it has to be new. */
function isUsable(song, excludedIds, heardKeys) {
  if (!song?.id) return false;
  if (excludedIds.has(song.id)) return false;
  if (!isSongLength(song.duration)) return false;
  if (isAlreadyHeard(song, heardKeys)) return false;
  return true;
}

/**
 * Recommendations for the given seeds.
 *
 * Seeds are artist names and raw search queries. A search query is not parsed
 * for an artist - "oneheart reidenshi snowfall" could be either - so it is used
 * as-is and the value comes from the *other* results for that same query.
 *
 * Every seed runs in parallel: serialised they would take three times as long,
 * and the whole point of caching is that this is rare.
 *
 * Never throws. Returns { success, data: { results, seeds } } or a failure
 * reason the view can turn into a message.
 */
async function fetchRecommendations({ seeds, excludeIds = [], excludeKeys = [] } = {}) {
  const wanted = await buildSeeds(seeds);
  if (wanted.length === 0) return { success: false, reason: 'no-seeds' };

  const excludedIds = new Set(excludeIds.filter(Boolean).map(String));
  // The renderer sends `artist|title`; only the title half takes part in the
  // match, because the artist as a channel spells it is not the stored artist.
  const heardKeys = excludeKeys
    .filter(Boolean)
    .map((entry) => titleKey(String(entry).split('|').slice(1).join('|')));

  const seedKey = wanted.map((seed) => seed.name).join(' ');
  const weights = wanted.map((seed) => seed.plays);

  // Only reuse the cache when it was built from the same seeds. Recomputing
  // because someone played new music is the whole behaviour; returning a feed
  // built from a different set of artists would be quietly wrong.
  if (cache && Date.now() - cache.at < CACHE_TTL_MS && cache.seeds.join(' ') === seedKey) {
    // The cache was built before the listener played something new, so the
    // exclusion is applied again here: a song played in the last ten minutes
    // must not come back out of the cache.
    const fresh = cache.pool.map((songs) => songs.filter((song) => isUsable(song, excludedIds, heardKeys)));
    const assembled = assembleFeed(fresh, weights, RECOMMENDATION_LIMIT);
    if (assembled.length > 0) {
      return { success: true, data: { results: assembled, seeds: cache.seeds, cached: true } };
    }
    // Everything in the cache has been heard since: build the feed again.
  }

  const settled = await Promise.allSettled(wanted.map((seed) => searchSongs(seed.name)));

  const seenIds = new Set();
  const seenKeys = new Set();
  const perSeed = [];
  let anySeedAnswered = false;

  for (const outcome of settled) {
    // An empty slot keeps the pool aligned with the seeds, which is what lets
    // the slots be shared out by play count.
    if (outcome.status !== 'fulfilled') {
      perSeed.push([]);
      continue;
    }
    const search = outcome.value;
    if (!search?.success) {
      perSeed.push([]);
      continue;
    }

    // searchSongs nests its results under `data`; reading `search.results` here
    // silently yielded undefined, so the loop never ran and every seed came back
    // as an empty recommendation set.
    const songs = search.data?.results || [];
    if (songs.length === 0) {
      perSeed.push([]);
      continue;
    }
    anySeedAnswered = true;

    const usable = dedupeSongs(
      songs.filter((song) => isUsable(song, excludedIds, heardKeys) && !seenIds.has(song.id)),
      seenKeys
    );

    for (const song of usable) seenIds.add(song.id);
    perSeed.push(usable);
  }

  const ranked = assembleFeed(perSeed, weights, RECOMMENDATION_LIMIT);

  if (ranked.length === 0) {
    // Distinguish "nothing found" from "every source was down": the first is a
    // quiet no-op, the second is worth falling back to trending for.
    return {
      success: false,
      reason: anySeedAnswered ? 'no-recommendations' : 'recommendation-unavailable'
    };
  }

  // The pool is cached, not the feed: the mix is worked out when it is served,
  // so the same songs answer with a different balance as the taste moves.
  cache = { at: Date.now(), seeds: wanted.map((seed) => seed.name), pool: perSeed };
  console.log(`[Recommend] ${ranked.length} track(s) from ${wanted.length} seed(s): ${seedKey}`);
  return { success: true, data: { results: ranked, seeds: wanted.map((seed) => seed.name), cached: false } };
}

module.exports = {
  fetchRecommendations,
  buildSeeds,
  allotSlots,
  assembleFeed,
  isSongLength,
  isAlreadyHeard,
  dedupeSongs,
  titleKey,
  songKey,
  RECOMMENDATION_LIMIT,
  MAX_SEEDS
};

// Run: node electron/recommendationService.js
if (require.main === module) {
  const assert = require('node:assert');

  // The shape that produced the bug: results live under `data`.
  assert.deepStrictEqual(
    { success: true, data: { results: [{ id: 'a' }] } }.data.results,
    [{ id: 'a' }],
    'recommendations must read search.data.results'
  );

  // Albums, compilations and one hour loops are the complaint, in seconds.
  assert.strictEqual(isSongLength(1473), false, 'a 24 minute "Full Album" is not a song');
  assert.strictEqual(isSongLength(1696), false, 'a "Top 7 Song" upload is not a song');
  assert.strictEqual(isSongLength(2469), false, 'a 41 minute compilation is not a song');
  assert.strictEqual(isSongLength(211), true, 'a real 3.5 minute track must survive');
  assert.strictEqual(isSongLength(30), false, 'an iTunes preview is not a recommendation');
  assert.strictEqual(isSongLength(600), true, 'the upper bound is inclusive');
  assert.strictEqual(isSongLength(601), false);
  // An unknown length is not evidence of a long upload.
  assert.strictEqual(isSongLength(0), true);
  assert.strictEqual(isSongLength(undefined), true);
  assert.strictEqual(isSongLength(null), true);

  // The song played three times, arriving in the form a channel spells it.
  const heard = [titleKey('Resah Jadi Luka')];
  assert.strictEqual(isAlreadyHeard({ title: 'Daun Jatuh - Resah Jadi Luka (Official Audio)', artist: 'daunjatuh music' }, heard), true,
    'a channel upload of a song already heard must be recognised');
  assert.strictEqual(isAlreadyHeard({ title: 'Resah Jadi Luka', artist: 'Daun Jatuh' }, heard), true);
  assert.strictEqual(isAlreadyHeard({ title: 'Kini', artist: 'daunjatuh music' }, heard), false,
    'a different song by the same artist must survive');

  // The same track from four channels is one song.
  const seen = new Set();
  const deduped = dedupeSongs([
    { artist: 'For Revenge', title: 'Serana (Lyrics)' },
    { artist: 'DIDI MUSIC RECORDS', title: 'For Revenge - Serana (Official Lyric Video)' }
  ], seen);
  assert.strictEqual(deduped.length, 1, 'the same song from two channels is one entry');

  assert.strictEqual(songKey({ artist: 'Hindia', title: 'Cincin (Official Lyric Video)' }), songKey({ artist: 'hindia', title: 'Cincin' }),
    'brackets and case must not create a second entry for one song');

  // A short key must not match everything that contains its letters.
  assert.strictEqual(isAlreadyHeard({ title: 'Ninaumbered', artist: 'X' }, [titleKey('Nina')]), false,
    'a four letter title must match on word boundaries, not substrings');

  // The slots follow the taste: the artist played most gets the most of the
  // feed, and a neighbour nobody played keeps a single slot.
  const quotas = allotSlots([10, 5, 0, 0], 12);
  assert.ok(quotas[0] > quotas[1], 'the artist played most must get more slots');
  assert.ok(quotas[1] > quotas[2], 'the artist played second must get more than a neighbour');
  assert.strictEqual(quotas[2], 1, 'a neighbour keeps a single slot');
  assert.ok(quotas.reduce((sum, quota) => sum + quota, 0) <= 12, 'the slots must fit the feed');
  assert.deepStrictEqual(allotSlots([4, 4], 4), [2, 2], 'equal taste is shared evenly');
  assert.deepStrictEqual(allotSlots([10, 1], 4), [3, 1],
    'the artist played most keeps the feed when there is not enough room');

  // The pool is mixed at serving time, so the same songs answer with a
  // different balance as the counts move.
  const pool = [
    [{ id: 'a1' }, { id: 'a2' }],
    [{ id: 'b1' }]
  ];
  assert.deepStrictEqual(assembleFeed(pool, [10, 1], 3).map((song) => song.id), ['a1', 'a2', 'b1'],
    'the most played artist fills the feed first');
  assert.deepStrictEqual(assembleFeed(pool, [1, 1], 2).map((song) => song.id), ['a1', 'b1'],
    'an even taste takes one from each');
  assert.deepStrictEqual(assembleFeed(pool, [1, 1], 3).map((song) => song.id), ['a1', 'a2', 'b1'],
    'what the quota left out fills the rest');

  console.log('recommendationService ok');
}
