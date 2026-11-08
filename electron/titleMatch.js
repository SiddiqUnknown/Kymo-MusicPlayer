// How a track title is matched against other services' data.
//
// Lives on its own because two very different features need the same rule -
// stream resolution and lyrics lookup - and a copy in each would drift.

/**
 * Search engines match far better on a clean title. Bracketed qualifiers are
 * the usual culprit - "(Remastered)", "(feat. X)", "[Official Video]",
 * "(Slowed down)" - and so are stray symbols. Letters and digits of every
 * script are kept so non-Latin titles survive intact.
 */
function sanitizeTitleForSearch(title) {
  const raw = String(title || '');
  let cleaned = raw;
  let previous;
  do {
    previous = cleaned;
    cleaned = cleaned.replace(/\([^()]*\)|\[[^\][]*\]|\{[^}]*\}/g, ' ');
  } while (cleaned !== previous);

  const commonSuffixes = /\b(?:official\s+(?:music\s+)?video|lyric\s+video|audio|visualizer|mv|hd|hq|4k|8k|ft\.?|feat\.?|featuring)\b/gi;
  cleaned = cleaned.replace(commonSuffixes, ' ');

  cleaned = cleaned
    .replace(/[^\p{L}\p{N}\s''&-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return cleaned || raw.replace(/\s+/g, ' ').trim();
}

/**
 * A track title with every bracketed qualifier gone:
 * "LEGACY (Slowed down)" -> "LEGACY"
 * "One More Time [Official Video] (Remastered)" -> "One More Time"
 */
const cleanTitle = (title) => sanitizeTitleForSearch(title);

/**
 * An artist name reduced to the form a service would have indexed. Same rule as
 * the title - "Daft Punk (Remastered)" and stray punctuation both hurt matching -
 * but it falls back to the original when cleaning leaves nothing, so a name made
 * entirely of punctuation is still searched for rather than dropped.
 */
const cleanArtist = (artist) => sanitizeTitleForSearch(artist) || String(artist || '').trim();

// Letters that carry a diacritic or a stroke have no precomposed ASCII form, so
// NFD cannot split them apart and they have to be named one by one. Anything
// outside this list that still folds badly is left alone rather than guessed at.
const FOLDABLE = [
  [/ø/g, 'o'], [/Ø/g, 'O'],
  [/æ/g, 'ae'], [/Æ/g, 'Ae'],
  [/œ/g, 'oe'], [/Œ/g, 'Oe'],
  [/ß/g, 'ss'], [/ẞ/g, 'SS'],
  [/đ/g, 'd'], [/Đ/g, 'D'],
  [/ð/g, 'd'], [/Ð/g, 'D'],
  [/þ/g, 'th'], [/Þ/g, 'Th'],
  [/ł/g, 'l'], [/Ł/g, 'L'],
  [/ħ/g, 'h'], [/Ħ/g, 'H'],
  [/ı/g, 'i'], [/İ/g, 'I'],
  [/ŋ/g, 'n'], [/Ŋ/g, 'N'],
  [/ŧ/g, 't'], [/ĸ/g, 'k'],
  [/ə/g, 'e'], [/Ə/g, 'E']
];

/**
 * Latin letters reduced to ASCII, so a search service will match them.
 *
 * sanitizeTitleForSearch deliberately keeps letters of every script, which is
 * right for LRCLIB. It is wrong for yt-dlp's `ytsearch1:`: a query carrying
 * non-ASCII letters returns nothing at all while still exiting 0, so the
 * download fails with no output to explain it. Folding is applied on top of
 * that rule rather than instead of it, so bracket stripping and symbol removal
 * still happen, and non-Latin scripts (CJK, Cyrillic) survive untouched.
 */
function asciiFold(value) {
  let folded = String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  for (const [pattern, replacement] of FOLDABLE) folded = folded.replace(pattern, replacement);
  return folded;
}

/**
 * Loop and duration tags, stripped before a title is searched for.
 *
 * A "(1 Hour Loop)" upload is a different and far larger recording than the song
 * the app streams, so leaving the tag in points the search at the loop and
 * invites downloading it. Bracketed tags are already gone by the time
 * sanitizeTitleForSearch has run, so these patterns are here for the ones that
 * are not bracketed: "Song 1 Hour Loop", "Song [10 Hours]", "Song (Loop)".
 */
const LOOP_TAGGED = /\b\d+(?:[.,]\d+)?\s*(?:hours?|hrs?|minutes?|mins?)\s+(?:loop|loops|version|remix|mix|edit)\b/gi;
// A bare length only means a duration tag when a loop word is present too;
// "24 Hours" is a perfectly good song title and must survive on its own.
const BARE_DURATION = /\b\d+\s*(?:hours?|hrs?)\b/gi;
const LOOP_WORD = /\bloop(?:s|ing|ed)?\b/gi;

function stripLoopTags(value) {
  const raw = String(value || '');
  if (!LOOP_WORD.test(raw)) return raw;
  // `test` advances lastIndex on a global pattern, so the flags are reset
  // before the next call rather than alternating between hit and miss.
  LOOP_WORD.lastIndex = 0;
  return raw
    .replace(LOOP_TAGGED, ' ')
    .replace(BARE_DURATION, ' ')
    .replace(LOOP_WORD, ' ');
}

/**
 * What to hand yt-dlp when looking for a track's video.
 *
 * "øneheart widøws (1 Hour Loop)" is searched as "oneheart widows": the loop tag
 * and the bracketed qualifiers go because neither matches the recording the app
 * streams, and the diacritics go because they match nothing.
 */
function youtubeSearchText(value) {
  return asciiFold(sanitizeTitleForSearch(stripLoopTags(value)))
    .replace(/\s+/g, ' ')
    .trim();
}

module.exports = { sanitizeTitleForSearch, cleanTitle, cleanArtist, asciiFold, stripLoopTags, youtubeSearchText };