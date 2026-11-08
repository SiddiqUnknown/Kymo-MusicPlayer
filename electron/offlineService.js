const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const { runYtDlp } = require('./ytDlp.js');
const { youtubeSearchText } = require('./titleMatch.js');
const { downloadsDir, readStore, writeStore } = require('./offlineStore.js');

// A full song over a slow link takes minutes, so this is deliberately far above
// the 45s the metadata lookups use.
const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;
const AUDIO_EXTS = ['.mp3', '.m4a', '.opus', '.webm', '.ogg', '.aac', '.flac', '.wav'];

// `[download]  42.3% of ~3.45MiB at 1.2MiB/s ETA 00:14` - only present because
// the caller passes --newline.
const PERCENT_PATTERN = /\[download\]\s+(\d+(?:\.\d+)?)%/;

// yt-dlp exits 0 with empty output when a search finds nothing, so a bare
// "did it succeed" check reports success for a lookup that never matched.
const NO_MATCH = 'no-video-found';
const PREVIEW_LENGTH = 'preview-length';
const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;

// Looking a video up is a metadata call, not a download, so it keeps the short
// timeout even though the download that follows is allowed to take minutes.
const SEARCH_TIMEOUT_MS = 60 * 1000;

/**
 * A filename-safe stem for a track id, for the rare track with no YouTube video
 * id to name the file after.
 *
 * Long ids are truncated, so a digest of the whole id is appended: without it
 * two ids sharing an 80-character prefix would resolve to the same filename and
 * one download would silently overwrite the other.
 */
function safeStem(trackId) {
  const raw = String(trackId);
  const slug = raw.replace(/[^a-z0-9_-]+/gi, '_');
  if (slug.length <= 60) return slug || 'track';
  return `${slug.slice(0, 60)}-${crypto.createHash('sha1').update(raw).digest('hex').slice(0, 8)}`;
}

/** The YouTube video id in a watch / short / share / embed URL, if it is one. */
function youtubeIdFrom(url) {
  try {
    const parsed = new URL(String(url));
    const host = parsed.hostname.replace(/^www\./, '');
    if (host === 'youtu.be') {
      const id = parsed.pathname.split('/').filter(Boolean)[0];
      return VIDEO_ID_PATTERN.test(id || '') ? id : null;
    }
    if (['youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(host)) {
      const fromQuery = parsed.searchParams.get('v');
      if (VIDEO_ID_PATTERN.test(fromQuery || '')) return fromQuery;
      const fromPath = parsed.pathname.split('/').filter(Boolean).pop();
      return VIDEO_ID_PATTERN.test(fromPath || '') ? fromPath : null;
    }
  } catch {
    // Not a URL at all; falls through to the search path.
  }
  return null;
}

// A YouTube search happily returns a 30-second preview upload, an ad-break
// bumper or a short clip ahead of the real song. Downloading one produces a
// track that ends at 0:30 with nothing wrong anywhere to explain it, so the
// expected length is checked before anything is fetched.
const MIN_DURATION_RATIO = 0.6;
// A loop or extended cut is the opposite failure: not broken, just enormous.
// It is reported but not rejected, because a wrong `duration` on the track
// record is common enough that refusing would break downloads that work.
const LOOP_DURATION_RATIO = 3;

// A track titled "(1 Hour Loop)" carries the loop's own length, so comparing a
// candidate against it rejects the standard 3-5 minute version as "too short".
// For those, the length in the metadata says nothing about which video is right,
// and the ratio gate is skipped rather than trusted.
const VARIANT_TITLE = /\bloop(?:s|ing|ed)?\b|\bslowed\b|\bsped\s*up\b|\breverb\b|\bextended\b|\bremix\b/i;

function judgeDuration(expected, actual) {
  const want = Number(expected);
  const got = Number(actual);
  if (!(want > 0) || !(got > 0)) return 'unknown';
  if (got < want * MIN_DURATION_RATIO) return 'too-short';
  if (got > want * LOOP_DURATION_RATIO) return 'too-long';
  return 'ok';
}

/** Whether a track's own duration is a usable yardstick for its candidates. */
function durationIsTrustworthy(track) {
  if (VARIANT_TITLE.test(String(track?.title || ''))) return false;
  return Number(track?.duration) > 0;
}

const MAX_CANDIDATES = 3;

async function findCandidate(track) {
  const expected = durationIsTrustworthy(track) ? Number(track.duration) : 0;

  for (const { label, query } of searchQueries(track)) {
    const results = await searchVideo(query);
    if (results.length === 0) {
      console.log(`[Offline] No video for "${track?.title}" via ${label}`);
      continue;
    }

    const judged = results.slice(0, MAX_CANDIDATES).map((candidate) => ({
      ...candidate,
      verdict: judgeDuration(expected, candidate.duration)
    }));

    const loop = judged.find((c) => c.verdict === 'too-long');
    if (loop) console.warn(`[Offline] "${track?.title}" matched a ${Math.round(loop.duration)}s upload; expected ~${Math.round(expected)}s`);

    const usable = judged.find((c) => c.verdict === 'ok' || c.verdict === 'unknown')
      || judged.find((c) => c.verdict === 'too-long');

    // Every candidate is a clip or a bumper, so there is no full-length upload
    // to fetch. Failing here is honest; downloading one would look like success.
    if (!usable) return { reason: PREVIEW_LENGTH };

    return { videoId: usable.id, duration: usable.duration, via: label };
  }

  return { reason: NO_MATCH };
}

async function searchVideo(query) {
  const outcome = await runYtDlp(
    ['--no-playlist', '--flat-playlist', '--print', '%(id)s %(duration)s', query],
    { timeoutMs: SEARCH_TIMEOUT_MS }
  );
  if (!outcome.ok) return [];

  return String(outcome.stdout)
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter(([id]) => VIDEO_ID_PATTERN.test(id))
    .map(([id, duration]) => ({ id, duration: Number(duration) || 0 }));
}

/**
 * The search queries to try, most precise first.
 *
 * The second drops the artist, which is the fallback for a song whose artist
 * field holds something YouTube has never heard of - a transliterated name, a
 * featured-artist string, a uploader's channel name. The title alone usually
 * still lands on it.
 */
function searchQueries(track) {
  const title = youtubeSearchText(track?.title);
  const artist = youtubeSearchText(track?.artist);
  if (!title) return [];
  return [
    { label: 'artist-and-title', query: `ytsearch1:${[artist, title].filter(Boolean).join(' ')}` },
    { label: 'title-only', query: `ytsearch1:${title}` }
  ];
}

/**
 * The video to download, resolved before anything is fetched.
 *
 * Resolving first is what lets the file be named after the video id: an id is
 * already ASCII, unique and eleven characters, so the filename needs no
 * sanitizing at all and cannot collide with another song's. A track that already
 * names its video skips the search entirely.
 */
async function resolveVideo(track) {
  const sourcePageUrl = typeof track?.sourcePageUrl === 'string' ? track.sourcePageUrl.trim() : '';
  if (sourcePageUrl) {
    const known = youtubeIdFrom(sourcePageUrl);
    // A non-YouTube source page still plays, but it gets the id-derived stem.
    return { videoId: known, target: sourcePageUrl, stem: known || safeStem(track?.id), via: 'source-page' };
  }

  const found = await findCandidate(track);
  if (!found.videoId) return { videoId: null, reason: found.reason };

  return { videoId: found.videoId, target: found.videoId, stem: found.videoId, via: found.via };
}

/**
 * Finds the file yt-dlp actually produced.
 *
 * Read back from the directory instead of predicted: `--audio-format mp3` needs
 * ffmpeg, and without it yt-dlp keeps the source container, so the extension is
 * only known after the fact. The stem is a video id, so exactly one file can
 * match and nothing has to be disambiguated.
 */
async function findProducedFile(dir, stem) {
  let names;
  try {
    names = await fs.readdir(dir);
  } catch {
    return null;
  }

  const candidates = names.filter((name) => (
    name.startsWith(`${stem}.`)
    && !name.endsWith('.part')
    && !name.endsWith('.ytdl')
    && AUDIO_EXTS.includes(path.extname(name).toLowerCase())
  ));
  if (candidates.length === 0) return null;

  const withStats = await Promise.all(candidates.map(async (name) => {
    const stat = await fs.stat(path.join(dir, name));
    return { name, size: stat.size, at: stat.mtimeMs };
  }));
  withStats.sort((a, b) => b.at - a.at);
  return withStats[0].size > 0 ? withStats[0] : null;
}

async function downloadOne(track, { baseDir, onFileProgress }) {
  const id = typeof track?.id === 'string' ? track.id.trim() : '';
  const title = typeof track?.title === 'string' ? track.title.trim() : '';
  if (!id || !title) return { id, ok: false, reason: 'missing-identity' };

  const video = await resolveVideo(track);
  if (!video.target) return { id, ok: false, reason: video.reason || NO_MATCH };

  const dir = downloadsDir(baseDir);
  await fs.mkdir(dir, { recursive: true });

  const outcome = await runYtDlp([
    '--newline',
    '--no-playlist',
    '--no-warnings',
    '-f', 'bestaudio/best',
    '-x',
    '--audio-format', 'mp3',
    '-o', path.join(dir, `${video.stem}.%(ext)s`),
    video.target
  ], {
    timeoutMs: DOWNLOAD_TIMEOUT_MS,
    onStdout: (chunk) => {
      for (const match of chunk.matchAll(PERCENT_PATTERN)) {
        onFileProgress(Number(match[1]));
      }
    }
  });

  if (!outcome.ok) {
    return { id, ok: false, reason: outcome.reason || 'download-failed', message: String(outcome.stderr || '').slice(-400) };
  }

  // yt-dlp can exit 0 having written nothing - a geo-block, an age gate, a
  // signature it could not solve. The file on disk is the only real answer, so
  // the download is not treated as successful until one is there.
  const produced = await findProducedFile(dir, video.stem);
  if (!produced) {
    console.warn(`[Offline] yt-dlp reported success but wrote no file for "${title}" (via ${video.via})`);
    return { id, ok: false, reason: 'no-file-produced' };
  }

  return {
    id,
    ok: true,
    file: produced.name,
    videoId: video.videoId,
    bytes: produced.size,
    title,
    artist: typeof track?.artist === 'string' ? track.artist.trim() : null
  };
}

/**
 * Downloads tracks one at a time and records them in the index.
 *
 * Sequential on purpose: yt-dlp is rate-limited per source, so a playlist of
 * forty tracks fired in parallel would fail most of them, and the reported
 * percentage would be meaningless. Tracks already on disk are reported as
 * `alreadyHave` and never re-fetched.
 *
 * Never throws: every outcome is a per-track result the view can render.
 */
async function downloadTracks(tracks, { baseDir, onProgress } = {}) {
  const wanted = Array.isArray(tracks) ? tracks.filter((track) => track && typeof track === 'object') : [];
  const existing = await readStore(baseDir);

  const stored = { ...existing };
  const downloaded = [];
  const alreadyHave = [];
  const failed = [];
  const total = wanted.length;

  // onProgress is a UI notification, never a result: it is called from the
  // per-track try/catch below and from two places outside it, and the one
  // implementation in this app sends over IPC, which throws the moment the
  // window goes away. Letting that escape would abandon every track after the
  // one being reported - a closed window would look exactly like a dead disk.
  const notify = (progress) => {
    if (typeof onProgress !== 'function') return;
    try {
      onProgress(progress);
    } catch (error) {
      console.warn('[Offline] Progress listener failed; continuing:', error.message);
    }
  };

  for (let index = 0; index < wanted.length; index++) {
    const track = wanted[index];
    const id = typeof track?.id === 'string' ? track.id.trim() : '';

    // The file has to be on disk as well as in the index: an entry whose file
    // was deleted by hand must be re-fetched rather than skipped, or the song
    // would sit in the library marked as available and then fail to play.
    const known = id ? stored[id] : null;
    if (known) {
      const stillThere = await findProducedFile(downloadsDir(baseDir), path.parse(known.file).name);
      if (stillThere) {
        alreadyHave.push({
          id,
          title: known.title,
          file: known.file,
          bytes: stillThere.size,
          status: 'skipped',
          message: 'Already downloaded'
        });
        notify({ done: index, total, percent: Math.round(((index + 1) / total) * 100), trackId: id, title: known.title, phase: 'already-have' });
        continue;
      }
      delete stored[id];
    }

    // Each track is settled on its own: a connection that drops, a disk that
    // refuses a write, an unexpected throw - none of them may end the run, or
    // one bad song costs the whole playlist and everything already fetched.
    // runYtDlp never rejects, so this only catches the surprises around it.
    let result;
    try {
      result = await downloadOne(track, {
        baseDir,
        onFileProgress: (filePercent) => {
          notify({
            done: index,
            total,
            // Each track contributes an equal share, so a 90%-downloaded track
            // moves the bar by 90% of one track rather than stalling at 0.
            percent: Math.round(((index + filePercent / 100) / total) * 100),
            trackId: id,
            title: track?.title || null,
            phase: 'downloading'
          });
        }
      });
    } catch (error) {
      console.warn(`[Offline] "${track?.title}" failed unexpectedly:`, error.message);
      result = { id, ok: false, reason: 'download-threw', message: error.message };
    }

    if (result.ok) {
      stored[result.id] = {
        id: result.id,
        title: result.title,
        artist: result.artist,
        file: result.file,
        videoId: result.videoId,
        bytes: result.bytes,
        savedAt: new Date().toISOString()
      };
      downloaded.push({ id: result.id, title: result.title, file: result.file, bytes: result.bytes });
      notify({ done: index + 1, total, percent: Math.round(((index + 1) / total) * 100), trackId: result.id, title: result.title, phase: 'done' });
    } else {
      failed.push({ id, title: track?.title || null, reason: result.reason, message: result.message || null });
      notify({ done: index + 1, total, percent: Math.round(((index + 1) / total) * 100), trackId: id, title: track?.title || null, phase: 'failed' });
    }
  }

  if (downloaded.length > 0) {
    const write = await writeStore(stored, baseDir);
    if (!write.ok) console.error(`[Offline] Could not write the index (${write.reason}):`, write.error);
  }

  console.log(`[Offline] ${downloaded.length} downloaded, ${alreadyHave.length} already on disk, ${failed.length} failed`);
  return { ok: failed.length === 0, downloaded, alreadyHave, failed, tracks: stored };
}

module.exports = { downloadTracks, resolveVideo, searchQueries, judgeDuration, durationIsTrustworthy, youtubeIdFrom, safeStem, NO_MATCH, PREVIEW_LENGTH };
