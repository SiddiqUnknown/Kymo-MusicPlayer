const fs = require('node:fs/promises');
const path = require('node:path');

// Bumped when the persisted shape changes. Older payloads are preserved
// instead of being reinterpreted, because a playlist file is user data.
const FILE_VERSION = 1;
const FILE_NAME = 'playlists.json';

// Required lazily, and only as a fallback: this module stays a plain Node
// module that main.js composes, and tests can pass an explicit baseDir.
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

function optionalString(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function seconds(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
}

function count(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.trunc(numeric) : null;
}

function normalizeLyrics(lyrics) {
  if (!Array.isArray(lyrics)) return [];
  return lyrics
    .filter(line => line && typeof line.text === 'string' && Number.isFinite(Number(line.time)))
    .map(line => ({ time: Number(line.time), text: line.text }));
}

// The stored file is an untrusted boundary: it can be hand-edited and it can
// come from an older build. Normalize once, here, so every consumer - render,
// delete-by-id, stream resolution - sees the same shape. Keep these fields in
// sync with the track mapping in playlistSources.js and src/services/ipcBridge.js.
function normalizeSong(song, playlistId, index) {
  if (!song || typeof song !== 'object') return null;
  const title = optionalString(song.title);
  if (!title) return null;

  return {
    id: optionalString(song.id) || `${playlistId}-track-${index}`,
    title,
    artist: optionalString(song.artist) || 'Unknown Artist',
    album: optionalString(song.album),
    duration: seconds(song.duration),
    cover: optionalString(song.cover),
    spotifyUri: optionalString(song.spotifyUri),
    sourcePageUrl: optionalString(song.sourcePageUrl),
    audioUrl: optionalString(song.audioUrl),
    previewOnly: song.previewOnly === true,
    requiresFullAudio: song.requiresFullAudio === true,
    lyrics: normalizeLyrics(song.lyrics)
  };
}

function normalizePlaylist(playlist, index, takenIds) {
  if (!playlist || typeof playlist !== 'object') return null;

  let id = optionalString(playlist.id) || `restored-${index}`;
  // Ids key the React list and drive delete-by-id, so they must stay unique.
  while (takenIds.has(id)) id = `${id}-${index}`;
  takenIds.add(id);

  return {
    id,
    name: optionalString(playlist.name) || 'Untitled playlist',
    // Kept so "newest first" ordering survives a restart. Without it here the
    // field would be written but silently dropped on the next read.
    createdAt: Number(playlist.createdAt) || 0,
    owner: optionalString(playlist.owner),
    cover: optionalString(playlist.cover),
    description: optionalString(playlist.description) || '',
    songs: (Array.isArray(playlist.songs) ? playlist.songs : [])
      .map((song, songIndex) => normalizeSong(song, id, songIndex))
      .filter(Boolean),
    trackTotal: count(playlist.trackTotal),
    tracksTruncated: playlist.tracksTruncated === true,
    sourceTrackLimit: count(playlist.sourceTrackLimit),
    source: optionalString(playlist.source),
    sourceUrl: optionalString(playlist.sourceUrl),
    importedVia: optionalString(playlist.importedVia)
  };
}

function normalizePlaylists(value) {
  const takenIds = new Set();
  return value.map((playlist, index) => normalizePlaylist(playlist, index, takenIds)).filter(Boolean);
}

// A payload we cannot read is the only copy of the user's playlists, so keep it
// next to the store instead of letting the next successful write destroy it.
async function preserveUnreadable(file, raw, _reason) {
  const backup = `${file}.unreadable-${Date.now()}`;
  try {
    await fs.writeFile(backup, raw, 'utf8');
    return backup;
  } catch {
    return null;
  }
}

async function readPlaylistFile(file) {
  let raw;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { status: 'empty', playlists: [] };
    return { status: 'unreadable', playlists: [], reason: error.code || 'read-failed', error: error.message, path: file };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const backup = await preserveUnreadable(file, raw);
    return { status: 'corrupt', playlists: [], reason: 'invalid-json', error: error.message, path: file, backup };
  }

  if (!parsed || typeof parsed !== 'object' || parsed.version !== FILE_VERSION || !Array.isArray(parsed.playlists)) {
    const backup = await preserveUnreadable(file, raw);
    return { status: 'corrupt', playlists: [], reason: 'unsupported-payload', path: file, backup };
  }

  return { status: 'loaded', playlists: normalizePlaylists(parsed.playlists), path: file };
}

async function loadPlaylists({ baseDir } = {}) {
  return readPlaylistFile(storePath(baseDir));
}

async function writePlaylistFile(playlists, baseDir) {
  const dir = baseDir || defaultBaseDir();
  const file = storePath(dir);
  const payload = {
    version: FILE_VERSION,
    savedAt: new Date().toISOString(),
    playlists: Array.isArray(playlists) ? playlists : []
  };
  // Write beside the store and rename into place, so an interrupted write can
  // never leave a half-written playlists.json behind.
  const temp = `${file}.${process.pid}.tmp`;

  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(temp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    await fs.rename(temp, file);
    return { ok: true, path: file };
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    return { ok: false, reason: error.code || 'write-failed', error: error.message, path: file };
  }
}

// Serialized so two edits in quick succession cannot interleave their renames.
let pendingWrite = Promise.resolve();

function savePlaylists(playlists, { baseDir } = {}) {
  const write = pendingWrite.then(() => writePlaylistFile(playlists, baseDir));
  pendingWrite = write.then(() => undefined, () => undefined);
  return write;
}

module.exports = { loadPlaylists, savePlaylists, normalizePlaylists, FILE_VERSION, FILE_NAME };