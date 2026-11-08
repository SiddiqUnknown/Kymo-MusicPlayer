/**
 * Where the playhead is on the lyrics' own timeline.
 *
 * Kept out of the view so the timing rules have one owner: the highlighted
 * line, the karaoke word highlight and the seek-back all have to agree on what
 * "now" means, and three copies of this arithmetic is three chances to drift.
 * It is plain JS for the same reason - the checks in
 * scripts/verify-lyric-sync.mjs run it without a DOM.
 */

/**
 * The wall-clock position expressed in the lyrics' own timeline.
 *
 * `lrclibDuration / audioDuration` is the factor that maps the playing audio
 * back onto the recording the lyrics were timed against: a 384s slowed version
 * of a 320s song scales 0.83, and the manual control trims that further.
 *
 * The offset moves the lyrics along the song, and a positive offset shows them
 * LATER: the line that belongs at `L` is highlighted once the audio has
 * reached `(L + offset) / ratio`. That is the direction the sync controls
 * describe, so a positive offset means the text lags the voice and a negative
 * one means it runs ahead.
 *
 * This is reached from the timeupdate handler, a ref, and the offset/speed
 * effect, so it treats a missing or half-built timing object as "no
 * calibration" instead of letting one malformed field take down the view: an
 * uncalibrated position is still a usable one, whereas a throw here leaves the
 * track with no lyrics at all.
 */
export function toLyricsTime(audioTime, timing) {
  const time = Number(audioTime);
  if (!Number.isFinite(time)) return 0;

  // Each field stands on its own, so a timing object missing only one of them
  // still uses the other rather than silently dropping it.
  const ratio = Number(timing?.ratio);
  const offset = Number(timing?.offset);
  return (time * (Number.isFinite(ratio) ? ratio : 1))
    - (Number.isFinite(offset) ? offset : 0);
}

/**
 * The line being sung at a point in the song, or -1 before the first one.
 *
 * `audioTime` is the player's clock; `timing` carries the calibration. Pass
 * the raw clock and the calibration, or a position that is already on the
 * lyrics' timeline and no calibration at all.
 */
export function findActiveIndex(lyrics, audioTime, timing) {
  if (!Array.isArray(lyrics) || lyrics.length === 0) return -1;

  const now = toLyricsTime(audioTime, timing);
  for (let index = 0; index < lyrics.length; index++) {
    const start = lyrics[index].time;
    const next = lyrics[index + 1];
    const end = next ? next.time : Infinity;
    if (now >= start && now < end) return index;
  }
  return -1;
}

/**
 * The player position that shows a given line, the inverse of toLyricsTime.
 *
 * Tapping a lyric line has to land on that line, so the calibration is undone
 * rather than applied: `(lineTime + offset) / ratio`.
 */
export function toAudioTime(lineTime, timing) {
  const time = Number(lineTime);
  if (!Number.isFinite(time)) return 0;

  const ratio = Number(timing?.ratio);
  const offset = Number(timing?.offset);
  const scale = Number.isFinite(ratio) && ratio !== 0 ? ratio : 1;
  const shift = Number.isFinite(offset) ? offset : 0;
  return Math.max(0, (time + shift) / scale);
}
