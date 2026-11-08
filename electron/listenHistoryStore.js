const fs = require('node:fs/promises');
const path = require('node:path');

// The listen history used to live in renderer localStorage, and Chromium's
// leveldb only commits on a clean shutdown - a force-killed app left the most
// recent listens stranded in the write-ahead log, unreadable and unrecoverable.
// This is a plain JSON file in userData instead, written atomically, so a listen
// survives the same way a playlist does.
const FILE_VERSION = 1;
const FILE_NAME = 'listen_history.json';

// Must match MAX_PLAYS in src/services/listenHistory.js. Trimming happens on
// both sides so the cap holds even if only one of them is running.
const MAX_PLAYS = 400;

// Every track that was ever started, whatever its length. The plays list
// only counts what was listened to for a while; this one is the memory of
// "this has been heard", which is what keeps the home feed from offering it
// back. A set of ids and titles rather than a log: the same song is one
// entry however many times it was pressed.
const MAX_PLAYED = 500;

// The last list written, so the recommendation lookup can exclude what has
// been played without the renderer having to hand the whole set over.
let knownPlayed = [];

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

function text(value, max = 120) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function artistKey(artist) {
  const value = text(artist);
  return value ? value.toLowerCase().replace(/\s+/g, ' ') : null;
}

// Same rule as the renderer's normalizePlay: a play we cannot attribute to an
// artist is useless as a seed, so it is dropped rather than half-stored.
function normalizePlay(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const title = text(entry.title);
  const artist = text(entry.artist);
  if (!title || !artist) return null;
  return {
    id: text(entry.id) || `${artistKey(artist)}|${title.toLowerCase()}`,
    title,
    artist,
    at: Number(entry.at) || 0
  };
}

function normalizePlays(value) {
  return value.map(normalizePlay).filter(Boolean).slice(-MAX_PLAYS);
}

/**
 * The set of tracks that have been played, newest last.
 *
 * One entry per track: a song pressed five times is still one song, and the
 * list is a set of what exists in the listener's ears rather than a log of
 * presses. The title and artist are kept next to the id because the same song
 * uploaded by another channel has a different id, and the title is what
 * recognises it.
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

// A payload we cannot read is the only copy of the listener's history, so keep
// it beside the store instead of letting the next write destroy it.
async function preserveUnreadable(file, raw) {
  const backup = `${file}.unreadable-${Date.now()}`;
  try {
    await fs.writeFile(backup, raw, 'utf8');
    return backup;
  } catch {
    return null;
  }
}

async function loadListenHistory({ baseDir } = {}) {
  const file = storePath(baseDir);

  let raw;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { status: 'empty', plays: [] };
    return { status: 'unreadable', plays: [], reason: error.code || 'read-failed', error: error.message, path: file };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const backup = await preserveUnreadable(file, raw);
    return { status: 'corrupt', plays: [], reason: 'invalid-json', error: error.message, path: file, backup };
  }

  if (!parsed || typeof parsed !== 'object' || parsed.version !== FILE_VERSION || !Array.isArray(parsed.plays)) {
    const backup = await preserveUnreadable(file, raw);
    return { status: 'corrupt', plays: [], reason: 'unsupported-payload', path: file, backup };
  }

  const plays = normalizePlays(parsed.plays);
  // The played list is optional: a file written before it existed has none,
  // and that is an empty set of what has been played, not a broken file.
  const played = normalizePlayed(parsed.played);
  knownPlayed = played;
  return { status: 'loaded', plays, played, path: file };
}

async function writeListenHistoryFile(plays, played, baseDir) {
  const dir = baseDir || defaultBaseDir();
  const file = storePath(dir);
  const payload = {
    version: FILE_VERSION,
    savedAt: new Date().toISOString(),
    plays: normalizePlays(Array.isArray(plays) ? plays : []),
    played: normalizePlayed(played)
  };
  knownPlayed = payload.played;
  // Write beside the store and rename into place: an interrupted write can never
  // leave a half-written file behind. This is the whole reason for not using
  // localStorage in the first place.
  const temp = `${file}.${process.pid}.tmp`;

  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(temp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    await fs.rename(temp, file);
    return { ok: true, path: file, plays: payload.plays, played: payload.played };
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    return { ok: false, reason: error.code || 'write-failed', error: error.message, path: file };
  }
}

// Serialized so two listens in quick succession cannot interleave their renames.
let pendingWrite = Promise.resolve();

function saveListenHistory(plays, played, { baseDir } = {}) {
  const write = pendingWrite.then(() => writeListenHistoryFile(plays, played, baseDir));
  pendingWrite = write.then(() => undefined, () => undefined);
  return write;
}

/**
 * The tracks that have been played, as this process last saw them.
 *
 * The recommendation lookup uses it to keep the home feed from offering back
 * something the listener has already heard, without the renderer having to
 * send the whole set with every request.
 */
function knownPlayedTracks() {
  return knownPlayed;
}

module.exports = {
  loadListenHistory,
  saveListenHistory,
  knownPlayedTracks,
  normalizePlays,
  normalizePlayed,
  FILE_VERSION,
  FILE_NAME,
  MAX_PLAYS,
  MAX_PLAYED
};
