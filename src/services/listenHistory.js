// What the listener actually played.
//
// Deliberately local and deliberately small: this is a private record of
// someone's habits, it never leaves the machine, and the user can erase it from
// the home view.
//
// It used to live in renderer localStorage. That was a mistake: Chromium commits
// localStorage to leveldb only on a clean shutdown, so a force-killed app left
// the most recent listens stranded in the write-ahead log where nothing could
// read them back. The Electron main process now owns a JSON file in userData and
// writes it atomically, exactly like playlists.json. Storage failures degrade to
// "no history" rather than throwing - a broken history is a missing feature, not
// a reason to take the app down.

// Legacy key, read once so an existing history is carried over rather than lost.
const LEGACY_KEY = 'siddtify.listenHistory';

// Size: 400 entries of about 80 bytes is ~32 KB against a ~5 MB origin quota.
const MAX_PLAYS = 400;

// The played set: 500 entries of about 70 bytes is ~35 KB.
const MAX_PLAYED = 500;

// The loaded plays, newest last. Module-level because recordPlay has to append to
// what is already there and the renderer's state is not reachable from here.
let cache = [];

// Every track that was ever started, whatever its length. The plays list only
// counts what was listened to; this one is the memory of "this has been
// heard", which is what keeps the home feed from offering it back.
let playedCache = [];

function text(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 120) : null;
}

/**
 * The key an artist is counted under.
 *
 * Case and spacing vary between the search path, an import, and a queue, so
 * "OneHeart", "oneheart" and "oneheart " are one artist. No attempt is made to
 * strip suffixes like "- Topic" or "(Official)": those are guesses that merge
 * genuinely different acts, and a near-miss just costs one extra seed.
 */
export function artistKey(artist) {
  const value = text(artist);
  return value ? value.toLowerCase().replace(/\s+/g, ' ') : null;
}

function normalizePlay(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const title = text(entry.title);
  const artist = text(entry.artist);
  // Both are needed: a play we cannot attribute to an artist is useless as a
  // seed, and the title is what the recommendations get filtered against.
  if (!title || !artist) return null;
  return {
    id: text(entry.id) || `${artistKey(artist)}|${title.toLowerCase()}`,
    title,
    artist,
    at: Number(entry.at) || 0
  };
}

function normalizePlays(value) {
  return (Array.isArray(value) ? value : []).map(normalizePlay).filter(Boolean).slice(-MAX_PLAYS);
}

/**
 * The set of tracks that have been played, newest last.
 *
 * One entry per track: a song pressed five times is still one song. The title
 * and artist travel with the id because the same song uploaded by another
 * channel has a different id, and the title is what recognises it.
 */
function normalizePlayed(value) {
  const entries = (Array.isArray(value) ? value : [])
    .map((entry) => {
      if (!entry || typeof entry !== 'object') return null;
      const id = text(entry.id);
      if (!id) return null;
      return { id, title: text(entry.title) || '', artist: text(entry.artist) || '' };
    })
    .filter(Boolean);

  const seen = new Set();
  const unique = [];
  // Backwards, so the most recent mention of a track is the one kept.
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    unique.unshift(entry);
  }
  return unique.slice(-MAX_PLAYED);
}

/* ---------------------------------------------------------------- the store */

async function request(action, ...args) {
  if (typeof action !== 'function') return { missing: true };
  try {
    return await action(...args);
  } catch (error) {
    return { missing: false, threw: error?.message };
  }
}

const bridge = () => window.siddtifyApi?.listenHistory;

async function readFile() {
  const outcome = await request(bridge()?.load);
  if (outcome?.missing) return { available: false };
  if (Array.isArray(outcome?.plays)) {
    return {
      available: true,
      plays: normalizePlays(outcome.plays),
      played: normalizePlayed(outcome.played)
    };
  }
  return { available: false };
}

// The payload is read from the module caches at the moment of the call, so
// whichever of the two writes lands last still carries the other's newest
// entry: a listen recorded while a track was being started is not lost.
async function writeFile(plays = cache, played = playedCache) {
  const result = await request(bridge()?.save, plays, played);
  return result?.ok === true;
}

/**
 * The localStorage history, if this profile still has one.
 *
 * window.localStorage throws SecurityError outright in some privacy modes, so
 * every access is inside the try.
 */
function readLegacy() {
  try {
    const raw = window.localStorage?.getItem(LEGACY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.plays)) return [];
    return normalizePlays(parsed.plays);
  } catch {
    return [];
  }
}

function dropLegacy() {
  try {
    window.localStorage?.removeItem(LEGACY_KEY);
  } catch {
    // Nothing stored, or storage is disabled. The file is the source of truth now.
  }
}

/**
 * Loads the history, migrating an old localStorage one on the way in.
 *
 * Never rejects. Returns the plays (oldest first) and the set of tracks that
 * have been played, both empty on any kind of failure.
 */
export async function loadListenHistory() {
  const fromFile = await readFile();
  if (!fromFile.available) {
    // No bridge (a plain browser) or the file could not be read. Keeping the
    // legacy copy rather than deleting it is deliberate: an unreadable file
    // must never be the reason a history is thrown away.
    cache = readLegacy();
    playedCache = [];
    return { plays: cache, played: playedCache };
  }

  if (fromFile.plays.length > 0) {
    cache = fromFile.plays;
    playedCache = fromFile.played;
    // The file has the history, so the old copy is now redundant.
    if (readLegacy().length > 0) dropLegacy();
    return { plays: cache, played: playedCache };
  }

  // File is empty. This is either a first run or a history that never committed,
  // so carry over anything localStorage still has before starting fresh.
  const legacy = readLegacy();
  if (legacy.length === 0) {
    cache = [];
    playedCache = fromFile.played;
    return { plays: cache, played: playedCache };
  }
  const saved = await writeFile(legacy, fromFile.played);
  if (saved) {
    dropLegacy();
    console.info(`[ListenHistory] Migrated ${legacy.length} play(s) from localStorage to the file store`);
  }
  cache = legacy;
  playedCache = fromFile.played;
  return { plays: cache, played: playedCache };
}

/**
 * Records one finished listen.
 *
 * Repeats are kept on purpose - hearing the same song twice is a stronger
 * signal than hearing it once, and that count is the whole basis for picking
 * seeds. Returns the new list so the caller can render from it directly.
 */
export async function recordPlay(track) {
  const entry = normalizePlay({ ...track, at: Date.now() });
  if (!entry) return cache;
  cache = normalizePlays([...cache, entry]);
  await writeFile();
  return cache;
}

/**
 * Records that a track was started, however briefly.
 *
 * This is the "has been heard" memory, and it is deliberately looser than the
 * listen count: a song skipped after five seconds has still been heard, and
 * the home feed has no business offering it back. Returns the new list.
 */
export async function recordStarted(track) {
  const id = text(track?.id);
  if (!id) return playedCache;
  const entry = { id, title: text(track?.title) || '', artist: text(track?.artist) || '' };
  playedCache = normalizePlayed([...playedCache, entry]);
  await writeFile();
  return playedCache;
}

export async function clearListenHistory() {
  cache = [];
  playedCache = [];
  dropLegacy();
  await writeFile();
  return { plays: cache, played: playedCache };
}

/**
 * The most-played artists, most-played first.
 *
 * Ties break on the most recent listen rather than alphabetically, so a burst
 * of one artist right now outranks a longer total of someone played long ago.
 *
 * The count travels with the name: how often an artist was played is what the
 * feed is supposed to follow, and the main process cannot work that out from
 * a list of names.
 */
export function topArtists(plays, limit = 3) {
  const counts = new Map();

  for (const play of plays) {
    const key = artistKey(play.artist);
    if (!key) continue;
    const existing = counts.get(key);
    if (existing) {
      existing.plays += 1;
      existing.at = Math.max(existing.at, Number(play.at) || 0);
    } else {
      counts.set(key, { key, name: play.artist, plays: 1, at: Number(play.at) || 0 });
    }
  }

  return [...counts.values()]
    .sort((a, b) => b.plays - a.plays || b.at - a.at)
    .slice(0, limit)
    .map((entry) => ({ name: entry.name, plays: entry.plays }));
}
