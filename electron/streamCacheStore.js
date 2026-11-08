// Persisted resolved stream URLs.
//
// Resolving a track costs a yt-dlp run, which measures around 3.4 seconds on
// this machine: a frozen yt-dlp.exe takes about 1.5s just to start, and the
// rest is the round trip to YouTube. Nothing about that can be made faster - the
// only thing that helps is not paying it twice.
//
// The in-memory cache in main.js lasts 30 minutes and dies with the process, so
// the first track of every launch paid the full price even for a song played
// yesterday. The URLs themselves live about six hours and carry their own
// expiry in the query string, which is enough to put them on disk.
//
// The catch is the `ip=` parameter every googlevideo URL carries: the URL is
// bound to the network address it was issued on. Changing network - a laptop
// moving between wifi and a phone hotspot - invalidates every entry at once.
// That is why EXPIRY_MARGIN_MS exists, and why an entry that does fail costs one
// wasted attempt and nothing more: the retry passes force:true, which skips the
// cache, and the fresh answer overwrites the bad entry.
const fs = require('node:fs/promises');
const path = require('node:path');

const FILE_VERSION = 1;
const FILE_NAME = 'resolved_streams.json';

// Roughly one evening of listening. Each entry is a URL string and a handful of
// numbers, so 200 is a few tens of kilobytes; past that the file stops being
// about tracks anyone is still coming back to.
const MAX_ENTRIES = 200;

// YouTube hands out about six hours, so a URL dropped well short of that is
// still comfortably valid and is still worth avoiding a 3.4 second resolve over.
const EXPIRY_MARGIN_MS = 30 * 60 * 1000;

function defaultBaseDir() {
  const { app } = require('electron');
  if (typeof app?.getPath !== 'function') {
    throw new Error('Electron userData is unavailable; pass an explicit baseDir');
  }
  return app.getPath('userData');
}

function storePath(baseDir) {
  return path.join(baseDir || defaultBaseDir(), FILE_NAME);
}

/**
 * When this audio URL stops working, from its own `expire` parameter.
 *
 * Returns milliseconds since the epoch, or null when the URL carries no
 * expiry or it is not one of ours - an unrecognised URL must be treated as
 * having no known life rather than as immortal.
 */
function parseExpiry(audioUrl) {
  const url = String(audioUrl || '');
  if (!url) return null;

  let query = '';
  try {
    query = new URL(url).searchParams.get('expire') || '';
  } catch {
    return null;
  }

  const seconds = Number(query);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return seconds * 1000;
}

/**
 * Whether a stored entry may still be handed to the player.
 *
 * The margin is applied to the expiry rather than compared against it, so an
 * entry is dropped before it is due to fail rather than at the moment it does.
 */
function isEntryUsable(entry, now = Date.now()) {
  if (!entry || typeof entry.audioUrl !== 'string' || !entry.audioUrl) return false;
  if (!Number.isFinite(entry.expiresAt) || entry.expiresAt <= 0) return false;
  return entry.expiresAt - EXPIRY_MARGIN_MS > now;
}

// The stored file is an untrusted boundary: it can be hand-edited and it can come
// from an older build. Entries that cannot be parsed are dropped rather than
// guessed at, because a wrong URL plays the wrong audio.
function normalizeEntries(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};

  const entries = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!key || !raw || typeof raw !== 'object') continue;
    const audioUrl = typeof raw.audioUrl === 'string' ? raw.audioUrl.trim() : '';
    if (!audioUrl) continue;
    entries[key] = {
      audioUrl,
      provider: typeof raw.provider === 'string' ? raw.provider : null,
      matchedTitle: typeof raw.matchedTitle === 'string' ? raw.matchedTitle : null,
      durationSeconds: Number(raw.durationSeconds) || 0,
      expiresAt: Number(raw.expiresAt) || parseExpiry(audioUrl) || 0,
      savedAt: Number(raw.savedAt) || 0
    };
  }
  return entries;
}

/** Newest first, oldest dropped once the cap is reached. */
function trimEntries(entries, limit = MAX_ENTRIES) {
  const keys = Object.keys(entries).sort((a, b) => (entries[b].savedAt || 0) - (entries[a].savedAt || 0));
  const kept = {};
  for (const key of keys.slice(0, limit)) kept[key] = entries[key];
  return kept;
}

async function loadResolvedStreams({ baseDir } = {}) {
  const file = storePath(baseDir);
  let raw;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { entries: {}, path: file };
    return { entries: {}, reason: error.code || 'read-failed', error: error.message, path: file };
  }

  try {
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.version !== FILE_VERSION || !parsed.entries) return { entries: {}, path: file };
    const entries = normalizeEntries(parsed.entries);
    const now = Date.now();
    const usable = Object.fromEntries(Object.entries(entries).filter(([, entry]) => isEntryUsable(entry, now)));
    return { entries: usable, path: file };
  } catch (error) {
    // A cache we cannot read is a cache we can rebuild. Nothing here is the only
    // copy of anything, so it is dropped rather than preserved.
    return { entries: {}, reason: 'invalid-json', error: error.message, path: file };
  }
}

/**
 * Adds one resolution to the store and writes it out.
 *
 * Writes are serialised so two tracks finishing at once cannot interleave their
 * renames, matching playlistStore.js.
 */
let pendingWrite = Promise.resolve();

function saveResolvedStream(cacheKey, resolved, { baseDir } = {}) {
  const write = pendingWrite.then(async () => {
    const dir = baseDir || defaultBaseDir();
    const file = storePath(dir);
    const { entries } = await loadResolvedStreams({ baseDir: dir });

    entries[cacheKey] = {
      audioUrl: resolved?.audioUrl || '',
      provider: resolved?.provider || null,
      matchedTitle: resolved?.matchedTitle || null,
      durationSeconds: Number(resolved?.durationSeconds) || 0,
      expiresAt: parseExpiry(resolved?.audioUrl) || 0,
      savedAt: Date.now()
    };

    const payload = {
      version: FILE_VERSION,
      savedAt: new Date().toISOString(),
      entries: trimEntries(entries)
    };
    const temp = `${file}.${process.pid}.tmp`;

    try {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(temp, `${JSON.stringify(payload)}\n`, 'utf8');
      await fs.rename(temp, file);
      return { ok: true, path: file, count: Object.keys(payload.entries).length };
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => {});
      return { ok: false, reason: error.code || 'write-failed', error: error.message, path: file };
    }
  });
  pendingWrite = write.then(() => undefined, () => undefined);
  return write;
}

module.exports = {
  loadResolvedStreams,
  saveResolvedStream,
  parseExpiry,
  isEntryUsable,
  normalizeEntries,
  trimEntries,
  FILE_VERSION,
  FILE_NAME,
  MAX_ENTRIES,
  EXPIRY_MARGIN_MS
};

// Run: node electron/streamCacheStore.js
if (require.main === module) {
  const assert = require('node:assert');

  const HOUR = 60 * 60 * 1000;
  const now = Date.now();

  // The expiry lives in the URL itself. These are the shapes googlevideo uses.
  const withExpiry = (seconds) => `https://rr1---sn-x.googlevideo.com/videoplayback?expire=${seconds}&itag=140&ip=1.2.3.4`;
  assert.strictEqual(parseExpiry(withExpiry(1792362292)), 1792362292 * 1000,
    'the expire parameter is seconds since the epoch');
  assert.strictEqual(parseExpiry('https://example.com/audio.mp3'), null,
    'a URL with no expire parameter has no known life');
  assert.strictEqual(parseExpiry(''), null);
  assert.strictEqual(parseExpiry('bukan-url'), null);
  assert.strictEqual(parseExpiry('https://x.test/a?expire=abc'), null,
    'an unparseable expire is not an expiry');

  // The margin is why an entry is dropped before it is due to fail.
  const makeEntry = (expiresAt) => ({ audioUrl: withExpiry(Math.floor(expiresAt / 1000)), expiresAt });
  assert.strictEqual(isEntryUsable(makeEntry(now + 6 * HOUR), now), true,
    'a fresh six hour URL is usable');
  assert.strictEqual(isEntryUsable(makeEntry(now + 45 * 60 * 1000), now), true,
    '45 minutes left is comfortably outside the 30 minute margin');
  assert.strictEqual(isEntryUsable(makeEntry(now + 10 * 60 * 1000), now), false,
    '10 minutes left is inside the margin, so the entry is dropped early');
  assert.strictEqual(isEntryUsable(makeEntry(now + EXPIRY_MARGIN_MS), now), false,
    'exactly at the margin is already too close');
  assert.strictEqual(isEntryUsable(makeEntry(now - 1000), now), false, 'an expired URL is not usable');
  assert.strictEqual(isEntryUsable({ audioUrl: 'https://x.test/a', expiresAt: 0 }, now), false,
    'an entry with no expiry is treated as unknown, not as immortal');
  assert.strictEqual(isEntryUsable(null, now), false);
  assert.strictEqual(isEntryUsable({ audioUrl: '', expiresAt: now + 6 * HOUR }, now), false);

  // The file is untrusted input.
  const messy = normalizeEntries({
    good: { audioUrl: 'https://x.test/a', provider: 'yt-dlp', expiresAt: now + 6 * HOUR, savedAt: 2 },
    noUrl: { provider: 'yt-dlp' },
    notAnObject: 'nope',
    alsoGood: { audioUrl: 'https://x.test/b' }
  });
  assert.deepStrictEqual(Object.keys(messy).sort(), ['alsoGood', 'good'],
    'entries without a usable URL are dropped, not repaired');
  assert.strictEqual(messy.alsoGood.expiresAt, 0, 'a missing expiry stays missing');

  // Newest survive the cap.
  const many = {};
  for (let i = 0; i < MAX_ENTRIES + 25; i++) many[`k${i}`] = { savedAt: i };
  assert.strictEqual(Object.keys(trimEntries(many)).length, MAX_ENTRIES, 'the cap is enforced');
  assert.ok(trimEntries(many)[`k${MAX_ENTRIES + 24}`], 'the newest entry must be the one kept');

  console.log('streamCacheStore ok');
}