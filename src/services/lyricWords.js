/**
 * Turning a lyric line into words that can be highlighted one at a time.
 *
 * Kept apart from the view so the timing rules have one owner: LRCLIB sends
 * either the word-level dialect of LRC, where every word carries its own
 * timestamp, or ordinary line-level LRC with only a start time per line. Both
 * arrive here and leave as `[{ text, time }]`, so the view never has to know
 * which kind it was handed.
 */
// How long an estimated word is allowed to run when the line has no following
// line to measure against - a final line, or two lines sharing a timestamp.
const ESTIMATED_LINE_SECONDS = 4;

// How long a line takes to sing, when the sheet carries no word timings.
//
// A singer gets through a line well before the next one starts: the gap
// between two lines is mostly the pause after the words, not the words
// themselves. Spreading the words over the whole gap left the glow trailing
// the voice by seconds - two to three of them on a slow line.
//
// Fast songs have short gaps and high character density (~14 char/s), where
// words fill most of the available time. Slow songs (ballads) have longer gaps
// and lower character density, where singers draw out notes and syllables
// across ~70% of the phrase before taking a breath for the next line.
const CHARS_PER_SECOND_BASE = 14;
const CHARS_PER_SECOND_SLOW = 4.8;
const CHARS_PER_SECOND_SHORT = 7.5;
const PHRASE_FILL_RATIO = 0.70;
const MIN_PAUSE_SECONDS = 0.5;
// Even a short line takes a moment to sing.
const MIN_LINE_SECONDS = 0.6;

/**
 * The words of one line, each with the time it starts being sung.
 *
 * Lines that carry real `<mm:ss.xx>` timings keep them untouched, which is what
 * makes a karaoke highlight land on the beat. Ordinary LRC has only a start time
 * per line, so the gap up to the next line is shared out in proportion to word
 * length: long words are held longer than short ones, so equal slices would
 * visibly drift away from the voice.
 *
 * The gap is only the ceiling, not the length of the line. A line is sung
 * inside the first part of it, and letting the words run to the end of the gap
 * is what put the glow seconds behind the singing.
 */
export function deriveWords(line, nextTime) {
  // If the sheet already carries word-level timings from LRCLIB, keep them untouched.
  if (Array.isArray(line?.words) && line.words.length > 0) {
    return line.words;
  }

  // No word timing - estimate from line text
  const pieces = String(line?.text || '').trim().split(/\s+/).filter(Boolean);
  if (pieces.length === 0) return [];

  const gap = Number.isFinite(nextTime) && nextTime > line.time
    ? nextTime - line.time
    : ESTIMATED_LINE_SECONDS;

  const totalChars = pieces.reduce((sum, piece) => sum + piece.length, 0);

  // Fast songs (and dense rap lines) deliver ~14 chars/sec.
  // Slow ballads draw words out down to ~4.8 chars/sec (or ~7.5 chars/sec for 1-2 word phrases).
  const minRate = totalChars <= 15 ? CHARS_PER_SECOND_SHORT : CHARS_PER_SECOND_SLOW;
  const minSpan = Math.max(MIN_LINE_SECONDS, totalChars / CHARS_PER_SECOND_BASE);
  const maxSpan = Math.max(MIN_LINE_SECONDS, totalChars / minRate);

  // In musical phrasing, singing naturally fills around 70% of the phrase gap,
  // leaving at least a brief breath/turnaround pause (>= 0.5s) before the next line.
  const phraseTarget = Math.max(MIN_LINE_SECONDS, Math.min(gap * PHRASE_FILL_RATIO, gap - MIN_PAUSE_SECONDS));

  // The span is guided by the musical phrase target, bounded between fast-tempo rate
  // and slow-ballad rate, and clamped to the gap.
  const span = Math.min(gap, Math.max(minSpan, Math.min(phraseTarget, maxSpan)));

  let elapsed = 0;
  return pieces.map((piece) => {
    const share = totalChars > 0 ? (piece.length / totalChars) * span : span / pieces.length;
    const word = { text: piece, time: line.time + elapsed };
    elapsed += share;
    return word;
  });
}

/** The last word of a line that has already started, or -1 before it begins. */
export function findActiveWord(words, now) {
  if (!Array.isArray(words) || words.length === 0) return -1;
  let found = -1;
  for (let index = 0; index < words.length; index++) {
    const t = Number(words[index]?.time);
    if (!Number.isFinite(t)) continue;
    if (t <= now) found = index;
    else break;
  }
  return found;
}

/**
 * How brightly a word is drawn, relative to the one being sung.
 *
 * The sung word is always full strength. Its neighbours are held well down -
 * past words fade further the longer ago they were, upcoming words further the
 * sooner they arrive - so the glowing word is unmistakably the one being sung.
 * Already-sung words keep a little more light than upcoming ones, which keeps
 * the eye able to find its place as it moves along the line.
 */
export function wordHeat(index, activeWord) {
  if (activeWord < 0) return 0.4;
  const distance = index - activeWord;
  if (distance === 0) return 1;
  if (distance < 0) return Math.max(0.35, 0.6 - Math.abs(distance) * 0.03);
  return Math.max(0.3, 0.5 - distance * 0.03);
}