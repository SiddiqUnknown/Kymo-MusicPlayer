// The manual lyrics correction, remembered per track.
//
// The app cannot work out a constant offset on its own: the lyrics are timed
// against one recording and the stream that plays may be another take of the
// same song, and only the listener can say which one is right. What the app
// can do is remember the answer and give it room to move.
//
// The range is wide on purpose. A lyric video runs a longer intro than the
// release it is taken from, and that difference is exactly the kind of offset
// nothing else can correct - ten seconds was not enough for the videos that
// needed it most, and a track that cannot be fixed at all is a track the
// listener gives up on.

export const OFFSET_MAX_SECONDS = 30;

// A difference in length beyond this is not the noise a length carries, it is
// another recording: the lyrics are timed against a take the listener is not
// playing, and no amount of scaling lines them up. A lyric video with a longer
// intro than the release is the usual case.
export const MASTER_MISMATCH_SECONDS = 3;

/**
 * Whether the lyrics have to be looked up again for the length that is really
 * playing.
 *
 * A lookup that ran without a length at all chose its master blind - that is
 * the case that needs this most, and the one the length arriving afterwards
 * makes checkable.
 *
 * @param {number} usedDuration - the length the lyrics on screen were looked
 *   up against, 0 when there was none.
 * @param {number} playingDuration - the length of the stream that is playing.
 */
export function shouldRecheck(usedDuration, playingDuration) {
  if (!playingDuration) return false;
  if (!usedDuration) return true;
  return Math.abs(playingDuration - usedDuration) >= MASTER_MISMATCH_SECONDS;
}

// The key is the track id, not the title: the title changes between the track
// the user picked and the track the resolver settled on, and a correction
// keyed on it was thrown away for exactly the tracks that needed it.
const STORAGE_PREFIX = 'siddtify.lyrics.offset.v3.';

// The old keys were `id|title`. They are still read when the new one is
// missing, so a correction that was already made is not lost.
const LEGACY_PREFIX = 'siddtify.lyrics.offset.v2.';

const clampOffset = (seconds) => Math.min(
  OFFSET_MAX_SECONDS,
  Math.max(-OFFSET_MAX_SECONDS, seconds)
);

const readRaw = (key) => {
  if (!key) return null;
  try {
    const raw = window.localStorage?.getItem(key);
    // A missing key is not a correction of zero: `Number(null)` is zero, and
    // treating it as one would end the search for an older key that does hold
    // the correction.
    if (raw === null || raw === undefined || raw === '') return null;
    const stored = Number(raw);
    return Number.isFinite(stored) ? clampOffset(stored) : null;
  } catch {
    return null;
  }
};

const writeRaw = (key, value) => {
  if (!key) return;
  try {
    if (Math.abs(value) < 0.05) window.localStorage?.removeItem(key);
    else window.localStorage?.setItem(key, String(value));
  } catch {
    // A blocked store only costs the correction on the next visit.
  }
};

/**
 * The keys a track's correction may live under, newest first.
 *
 * The id alone when there is one. Without an id the title and the artist are
 * the only thing left to tell two tracks apart.
 */
function offsetKeys(track) {
  const id = typeof track?.id === 'string' ? track.id.trim() : '';
  const title = typeof track?.title === 'string' ? track.title.trim() : '';
  const artist = typeof track?.artist === 'string' ? track.artist.trim() : '';
  const keys = [];

  if (id) {
    keys.push({ key: STORAGE_PREFIX + id, legacy: false });
    if (title) keys.push({ key: LEGACY_PREFIX + `${id}|${title}`, legacy: true });
    return keys;
  }

  if (title) keys.push({ key: STORAGE_PREFIX + `${title}|${artist}`, legacy: false });
  return keys;
}

/**
 * The correction stored for a track, in seconds. Positive means the lyrics
 * were late and have to be pulled earlier.
 */
export function readOffset(track) {
  const candidates = offsetKeys(track);
  for (const { key, legacy } of candidates) {
    const value = readRaw(key);
    if (value === null) continue;
    // A correction found under an old key is moved to the current one, so it
    // survives the next title change.
    if (legacy) writeRaw(candidates[0].key, value);
    return value;
  }
  return 0;
}

/**
 * Remembers the correction for a track.
 */
export function storeOffset(track, value) {
  const candidates = offsetKeys(track);
  if (candidates.length === 0) return;
  writeRaw(candidates[0].key, clampOffset(Number(value) || 0));
}
