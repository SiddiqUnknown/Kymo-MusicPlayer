const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');

const FILE_NAME = 'offline_tracks.json';
const FILE_VERSION = 1;

// The renderer plays local audio through this scheme rather than a file:// URL:
// the packaged window runs with webSecurity on, which blocks file:// from the
// app's own document. Registered as privileged in main.js and served by
// protocol.handle, which also gives <audio> the range support seeking needs.
const AUDIO_SCHEME = 'siddtify-offline';

// Same reasoning as playlistStore: required lazily so this stays a plain Node
// module that tests can drive with an explicit baseDir.
function defaultBaseDir() {
  const { app } = require('electron');
  if (typeof app?.getPath !== 'function') {
    throw new Error('Electron userData is unavailable; pass an explicit baseDir');
  }
  return app.getPath('userData');
}

function downloadsDir(baseDir) {
  return path.join(baseDir || defaultBaseDir(), 'downloads');
}

function storePath(baseDir) {
  return path.join(baseDir || defaultBaseDir(), FILE_NAME);
}

/**
 * The URL <audio> uses for a downloaded track.
 *
 * Encoded because a track id may contain characters that are not legal in a URL
 * path, and the id is the only untrusted part of it.
 */
function audioUrlFor(trackId) {
  return `${AUDIO_SCHEME}://track/${encodeURIComponent(String(trackId))}`;
}

function optionalString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

// The stored file is an untrusted boundary: hand-edited, or written by an older
// build. Only the filename is kept, never an absolute path, so moving the app
// data folder does not orphan every entry.
function normalizeEntry(trackId, value) {
  if (!value || typeof value !== 'object') return null;
  const file = optionalString(value.file);
  if (!file) return null;
  return {
    id: String(trackId),
    title: optionalString(value.title),
    artist: optionalString(value.artist),
    file,
    // Kept so a re-download can name the file the same way, and so the mapping
    // from a song to the video it came from survives a restart.
    videoId: optionalString(value.videoId),
    bytes: Number(value.bytes) > 0 ? Math.trunc(Number(value.bytes)) : 0,
    savedAt: optionalString(value.savedAt)
  };
}

function normalizeTracks(value) {
  if (!value || typeof value !== 'object') return {};
  const tracks = {};
  for (const [trackId, entry] of Object.entries(value)) {
    const normalized = normalizeEntry(trackId, entry);
    if (normalized) tracks[normalized.id] = normalized;
  }
  return tracks;
}

async function readStore(baseDir) {
  let raw;
  try {
    raw = await fs.readFile(storePath(baseDir), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    // An unreadable index must not block playback of what is already on disk;
    // downloads simply get re-recorded on the next pass.
    console.warn('[Offline] Could not read the index:', error.message);
    return {};
  }

  try {
    const parsed = JSON.parse(raw);
    if (parsed?.version !== FILE_VERSION || !parsed.tracks) return {};
    return normalizeTracks(parsed.tracks);
  } catch (error) {
    console.warn('[Offline] Index is not readable JSON:', error.message);
    return {};
  }
}

// Serialized so two downloads finishing together cannot interleave their renames.
let pendingWrite = Promise.resolve();

function writeStore(tracks, baseDir) {
  const dir = baseDir || defaultBaseDir();
  const file = storePath(dir);
  const payload = {
    version: FILE_VERSION,
    savedAt: new Date().toISOString(),
    tracks: normalizeTracks(tracks)
  };
  // Write beside the index and rename into place, so an interrupted write
  // cannot leave a half-written file pointing at tracks that are not there.
  const temp = `${file}.${process.pid}.tmp`;

  const write = pendingWrite.then(async () => {
    try {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(temp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      await fs.rename(temp, file);
      return { ok: true, path: file };
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => {});
      return { ok: false, reason: error.code || 'write-failed', error: error.message, path: file };
    }
  });

  pendingWrite = write.then(() => undefined, () => undefined);
  return write;
}

/**
 * Loads the index, dropping any entry whose file has since been deleted by hand
 * or by a cleanup tool. A stale entry would otherwise hand <audio> a path that
 * 404s, which reads to the user as a broken download rather than a missing one.
 */
async function loadOfflineTracks({ baseDir } = {}) {
  const dir = downloadsDir(baseDir);
  const stored = await readStore(baseDir);
  const tracks = {};
  const dropped = [];

  for (const [id, entry] of Object.entries(stored)) {
    try {
      const stat = await fs.stat(path.join(dir, entry.file));
      if (!stat.isFile() || stat.size === 0) throw new Error('empty');
      tracks[id] = { ...entry, bytes: entry.bytes || stat.size };
    } catch {
      dropped.push(id);
    }
  }

  if (dropped.length > 0) {
    await writeStore(tracks, baseDir);
    console.log(`[Offline] Dropped ${dropped.length} index entr(ies) with no file on disk`);
  }

  return { tracks, dir };
}

const CONTENT_TYPES = {
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.flac': 'audio/flac',
  '.wav': 'audio/wav',
  '.webm': 'audio/webm'
};

const NOT_FOUND = () => new Response('Not found', { status: 404 });

/**
 * One HTTP byte range: "bytes=0-99" -> { start, end }, inclusive, per RFC 7233.
 *
 * Returns 'unsatisfiable' for a well-formed range that starts past the end, and
 * null when there is nothing usable to apply - no header, a malformed one, or a
 * non-bytes unit. Callers treat null as "send the whole file", which is what
 * RFC 7233 requires for a range they cannot parse.
 */
function parseByteRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!match) return null;

  const [, rawStart, rawEnd] = match;
  let start;
  let end;

  if (rawStart === '') {
    // Suffix form: the last N bytes.
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === '' ? size - 1 : Number(rawEnd);
    if (!Number.isFinite(end)) return null;
    // An end past EOF is clamped rather than rejected.
    end = Math.min(end, size - 1);
  }

  if (!Number.isFinite(start) || start > end || start >= size || start < 0) return 'unsatisfiable';
  return { start, end };
}

/**
 * Serves a downloaded file over the audio scheme, with range support.
 *
 * Range support is not optional for this: <audio> loads in ranges and seeks by
 * asking for one. Handing it a response without `Accept-Ranges` and without 206
 * makes every seek re-read the file from byte 0, which is what cuts a track off
 * short and stalls its buffering. Serving it here rather than through a static
 * handler is also what lets the lookup stay against the index, so a crafted URL
 * still cannot reach a file that was never downloaded.
 */
function serveOfflineAudio(request, { baseDir } = {}) {
  let id;
  try {
    id = decodeURIComponent(new URL(request.url).pathname.replace(/^\/+/, ''));
  } catch {
    return NOT_FOUND();
  }
  if (!id) return NOT_FOUND();

  // Only the index names a file, so a path in the URL is never used directly.
  const entry = readStoreSync(baseDir)[id];
  if (!entry) return NOT_FOUND();

  const dir = path.resolve(downloadsDir(baseDir));
  const file = path.join(dir, entry.file);
  // resolve() before the comparison so an entry naming "../../x" cannot escape.
  if (path.dirname(path.resolve(file)) !== dir) return NOT_FOUND();

  let size;
  try {
    const stat = fsSync.statSync(file);
    if (!stat.isFile()) return NOT_FOUND();
    size = stat.size;
  } catch {
    return NOT_FOUND();
  }
  if (size === 0) return NOT_FOUND();

  const headers = {
    'content-type': CONTENT_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'accept-ranges': 'bytes',
    'cache-control': 'no-cache'
  };

  const range = parseByteRange(request.headers?.get?.('range'), size);

  if (range === 'unsatisfiable') {
    return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${size}` } });
  }

  if (!range) {
    return new Response(Readable.toWeb(fsSync.createReadStream(file)), {
      status: 200,
      headers: { ...headers, 'content-length': String(size) }
    });
  }

  return new Response(Readable.toWeb(fsSync.createReadStream(file, { start: range.start, end: range.end })), {
    status: 206,
    headers: {
      ...headers,
      'content-length': String(range.end - range.start + 1),
      'content-range': `bytes ${range.start}-${range.end}/${size}`
    }
  });
}

/**
 * The index, read synchronously.
 *
 * Deliberately not cached. Every audio request needs it, but the file is a few
 * KB and the mp3 being served is orders of magnitude larger, so a cache would
 * buy nothing measurable while risking a stale hit after a download or a
 * hand-deletion - and a single module-level cache cannot key on baseDir.
 */
function readStoreSync(baseDir) {
  try {
    const parsed = JSON.parse(fsSync.readFileSync(storePath(baseDir), 'utf8'));
    if (parsed?.version !== FILE_VERSION || !parsed.tracks) return {};
    return normalizeTracks(parsed.tracks);
  } catch {
    return {};
  }
}

async function deleteOfflineTracks(ids, { baseDir } = {}) {
  const stored = await readStore(baseDir);
  const dir = path.resolve(downloadsDir(baseDir));
  const removed = [];
  const failed = [];

  const idsToDelete = Array.isArray(ids) ? ids : [];
  if (idsToDelete.length === 0) return { ok: true, removed, failed };

  for (const id of idsToDelete) {
    const entry = stored[id];
    if (!entry) {
      failed.push({ id, reason: 'not-found' });
      continue;
    }

    const file = path.resolve(path.join(dir, entry.file));
    if (!file.startsWith(dir + path.sep) && file !== dir) {
      failed.push({ id, reason: 'invalid-path' });
      continue;
    }

    // Check if any other track in the index uses the same file
    const shared = Object.entries(stored).some(
      ([otherId, other]) => otherId !== id && other.file === entry.file
    );

    if (!shared) {
      try {
        await fs.unlink(file);
      } catch (error) {
        if (error.code !== 'ENOENT') {
          failed.push({ id, reason: 'delete-failed', message: error.message });
          continue;
        }
      }
    }

    delete stored[id];
    removed.push(id);
  }

  if (removed.length > 0) {
    const write = await writeStore(stored, baseDir);
    if (!write.ok) {
      return { ok: false, removed, failed, reason: 'index-write-failed', message: write.error };
    }
  }

  return { ok: failed.length === 0, removed, failed };
}

module.exports = {
  AUDIO_SCHEME,
  audioUrlFor,
  deleteOfflineTracks,
  downloadsDir,
  loadOfflineTracks,
  parseByteRange,
  readStore,
  serveOfflineAudio,
  writeStore
};

if (require.main === module) {
  (async () => {
    const os = require('node:os');
    const baseDir = path.join(os.tmpdir(), `siddtify-test-${Date.now()}`);
    const dir = downloadsDir(baseDir);

    console.log('[offlineStore self-check]');

    try {
      await fs.mkdir(dir, { recursive: true });

      const testFile = path.join(dir, 'test.mp3');
      await fs.writeFile(testFile, 'fake audio');

      const tracks = { 'track-1': { id: 'track-1', title: 'Test', artist: 'Artist', file: 'test.mp3', bytes: 10, savedAt: new Date().toISOString() } };
      await writeStore(tracks, baseDir);

      const result = await deleteOfflineTracks(['track-1'], { baseDir });
      if (!result.ok || result.removed.length !== 1) throw new Error('Delete failed');

      try {
        await fs.access(testFile);
        throw new Error('File still exists after delete');
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }

      const stored = await readStore(baseDir);
      if (stored['track-1']) throw new Error('Index entry still exists');

      const maliciousFile = path.join(dir, '..', '..', '..', 'etc', 'passwd');
      await fs.writeFile(maliciousFile, 'fake', 'utf8').catch(() => {});
      const tracksWithTraversal = { 'evil': { id: 'evil', title: 'Evil', artist: 'Hacker', file: '../../../etc/passwd', bytes: 4, savedAt: new Date().toISOString() } };
      await writeStore(tracksWithTraversal, baseDir);

      const traversal = await deleteOfflineTracks(['evil'], { baseDir });
      if (traversal.failed.length !== 1 || traversal.failed[0].reason !== 'invalid-path') {
        throw new Error('Path traversal not blocked');
      }

      console.log('✓ Delete removes file and index entry');
      console.log('✓ Path traversal blocked');
      console.log('[offlineStore] All checks passed');
    } catch (error) {
      console.error('[offlineStore] Self-check failed:', error.message);
      process.exit(1);
    } finally {
      await fs.rm(baseDir, { recursive: true, force: true }).catch(() => {});
    }
  })();
}

