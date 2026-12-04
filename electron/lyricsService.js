const { sanitizeTitleForSearch, cleanTitle, cleanArtist } = require('./titleMatch.js');

const API_BASE = 'https://lrclib.net/api';
const REQUEST_TIMEOUT_MS = 12000;
// LRCLIB answers with 429 after a handful of rapid calls, so requests are
// serialised and spaced rather than fired per view.
const MIN_INTERVAL_MS = 1200;
const RATE_LIMIT_COOLDOWN_MS = 60 * 1000;
const CACHE_TTL_MS = 60 * 60 * 1000;
// The `get` endpoint matches on duration; LRCLIB's own copy is frequently a
// second or two off the player's metadata, so the fallback search accepts a
// wider band.
const DURATION_TOLERANCE_SECONDS = 8;

// A song is longer than this. An entry that claims to be shorter is a stub
// left behind by a broken upload, not a recording with lyrics.
const MIN_SONG_SECONDS = 30;

const USER_AGENT = 'SiddTify/1.0 (local Electron music player)';

// A recording that runs at a different speed from the original. Only for these
// does a difference in length between the playing audio and the recording the
// lyrics were timed against mean the two have to be stretched to line up: a
// music video with an intro is longer too, but at the same tempo.
const SPEED_VARIANT = /slowed|sped[\s-]?up|speed[\s-]?up|nightcore|daycore/i;

const BRACKETED_QUALIFIERS = /\([^()]*\)|\[[^\][]*\]|\{[^{}]*\}/g;
const TRAILING_FEAT_CLAUSE = /\b(?:ft\.?|feat\.?|featuring|prod\.?(?:\s+by)?)\s+[^-|/:~]+$/i;
const VARIANT_PHRASES = /\b(?:(?:super|ultra|extreme|very|mega)\s+slowed|slowed(?:\s+down|\s+to\s+perfection|\s+and\s+reverb|\s*[+&]\s*reverb|\s+reverb|\s+version|\s+edit|\s+remix|\s+mix)?|sped[\s-]*up(?:\s+and\s+reverb|\s*[+&]\s*reverb|\s+reverb|\s+version|\s+edit|\s+remix|\s+mix)?|speed[\s-]*up(?:\s+version|\s+edit|\s+remix|\s+mix)?|nightcore|daycore|pitched(?:\s+down|\s+up)?|(?:with\s+)?reverb(?:ed)?|bass\s+boost(?:ed)?|full\s+bass|8d(?:\s+audio)?|3d\s+audio|spatial\s+audio|tiktok(?:\s+version|\s+remix|\s+edit|\s+mix|\s+viral|\s+audio|\s+trend|\s+slowed)?|(?:chill|sad|aesthetic|late\s+night|night\s+drive|vibes?|lofi|lo[\s-]fi|phonk|club|extended|original|radio|vip|dj|acoustic|live|studio|clean|explicit)\s+(?:mix|remix|edit|version|playlist)|remix|mix|mashup|bootleg|edit|version|ver|vip|ost|soundtrack|official\s+(?:music\s+)?video|official\s+audio|official\s+lyric(?:s)?(?:\s+video)?|lyric(?:s)?(?:\s+video)?|lirik(?:\s+lagu)?|terjemahan(?:\s+indonesia)?|sub\s+indo(?:nesia)?|eng(?:lish)?\s+sub(?:s)?|audio|visualizer|mv|hd|hq|4k|8k|full\s+album|full\s+song)\b/gi;
const ARTIST_CHANNEL_NOISE = /(?:\s*-\s*)?\b(?:topic|vevo|official(?:\s+channel|\s+music|\s+artist|\s+youtube)?|music\s+channel|youtube\s+channel)\b/gi;

function stripBrackets(value) {
  let cleaned = String(value || '');
  let previous;
  do {
    previous = cleaned;
    cleaned = cleaned.replace(BRACKETED_QUALIFIERS, ' ');
  } while (cleaned !== previous);
  return cleaned;
}

/**
 * Strips both bracketed qualifiers and unbracketed YouTube slowed/reverb/mix/lyric
 * modifiers so canonical LRCLIB entries can be found and matched.
 */
function stripVariantTags(title) {
  const raw = String(title || '');
  let cleaned = stripBrackets(raw);
  cleaned = cleaned.replace(TRAILING_FEAT_CLAUSE, ' ');
  cleaned = cleaned.replace(VARIANT_PHRASES, ' ');
  cleaned = cleaned
    .replace(/[^\p{L}\p{N}\s''&-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-&']+|[-\s&']+$/g, '')
    .trim();
  return cleaned || sanitizeTitleForSearch(raw);
}

function cleanLyricsArtist(artist) {
  const raw = String(artist || '');
  const withoutBrackets = stripBrackets(raw)
    .replace(/\b([a-z0-9]{2,})vevo\b/gi, '$1')
    .replace(ARTIST_CHANNEL_NOISE, ' ');
  return sanitizeTitleForSearch(withoutBrackets) || cleanArtist(raw);
}

/**
 * Splits a YouTube-style "Artist - Song Title (Slowed + Reverb)" string into
 * { artist, title } after stripping variant tags from each segment.
 */
function splitArtistTitle(rawTitle) {
  const unbracketed = stripBrackets(rawTitle);
  if (!/\s+(?:[-–—|:~]|\/\/)\s+/.test(unbracketed)) return null;
  const parts = unbracketed
    .split(/\s+(?:[-–—|:~]|\/\/)\s+/)
    .map((segment) => stripVariantTags(segment))
    .filter((segment) => Boolean(segment));
  if (parts.length < 2) return null;
  return {
    artist: parts[0],
    title: parts.slice(1).join(' ')
  };
}

function splitMashupTitles(title) {
  const clean = stripVariantTags(title);
  if (!/\s+(?:x|×|vs\.?)\s+/i.test(clean)) return [];
  return clean
    .split(/\s+(?:x|×|vs\.?)\s+/i)
    .map((part) => stripVariantTags(part))
    .filter((part) => part.length >= 2);
}

/**
 * Whether a name is a slowed or sped-up version.
 *
 * The regex carries no /g flag, so `test` keeps no state between calls.
 */
function isSpeedVariant(...names) {
  return names.some((name) => SPEED_VARIANT.test(String(name || '')));
}

/**
 * Whether the version of the song that is playing is a slowed or sped-up one.
 *
 * Every title that describes the actual recording has to be checked: the
 * canonical sheet the lookup settles for carries no tag, so the tag has to be
 * found somewhere else. The artist of an LRCLIB entry can carry it ("sped up +
 * slowed" is an indexed act), and `matchedTitle` is the title of the upload the
 * resolver is really playing, which often has the tag even when the playlist
 * title the user sees does not.
 *
 * `track` is what `fetchLyrics` was asked about; `candidate` the LRCLIB entry
 * picked. Both sides count: the app may be playing a slowed upload while
 * LRCLIB only has the canonical song, and the other way round.
 */
function resultSpeedVariant(track, candidate) {
  const trackIsVariant = isSpeedVariant(
    track?.title,
    track?.artist,
    track?.matchedTitle
  );
  const candidateIsVariant = isSpeedVariant(
    candidate?.trackName,
    candidate?.name,
    candidate?.artistName
  );
  // Only time-stretch when one side is a speed variant and the other is the
  // canonical recording. When both sides carry the speed tag, the LRC sheet is
  // already timed to the slowed/sped-up vocal tempo.
  return Boolean(trackIsVariant) !== Boolean(candidateIsVariant);
}

function extractSpeedKeyword(...names) {
  for (const name of names) {
    const text = String(name || '');
    if (/slowed/i.test(text)) return 'slowed';
    if (/sped[\s-]?up|speed[\s-]?up/i.test(text)) return 'sped up';
    if (/nightcore/i.test(text)) return 'nightcore';
    if (/daycore/i.test(text)) return 'daycore';
  }
  return null;
}


const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const cache = new Map();
let lastRequestAt = 0;
let cooldownUntil = 0;
let queue = Promise.resolve();

/** Serialises every outbound call so we never overlap, and backs off on 429. */
function schedule(run) {
  const task = queue.then(async () => {
    // While cooling down, fail immediately instead of waiting the cooldown out.
    // Holding the caller for a minute would leave the Lyrics tab spinning on
    // "Looking for lyrics..." long after the user gave up on it; the friendly
    // rate-limit message is the better answer, and a later attempt succeeds.
    if (Date.now() < cooldownUntil) {
      const error = new Error('RateLimited');
      error.name = 'RateLimited';
      throw error;
    }

    const sinceLast = Date.now() - lastRequestAt;
    if (sinceLast < MIN_INTERVAL_MS) await sleep(MIN_INTERVAL_MS - sinceLast);
    lastRequestAt = Date.now();

    try {
      return await run();
    } catch (error) {
      if (error?.name === 'RateLimited') cooldownUntil = Date.now() + RATE_LIMIT_COOLDOWN_MS;
      throw error;
    }
  });
  queue = task.then(() => undefined, () => undefined);
  return task;
}

async function requestJson(url) {
  const response = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });

  if (response.status === 404) return { found: false };
  if (response.status === 429) {
    const error = new Error('RateLimited');
    error.name = 'RateLimited';
    throw error;
  }
  if (!response.ok) return { found: false, reason: `http-${response.status}` };

  try {
    return { found: true, data: await response.json() };
  } catch (error) {
    return { found: false, reason: 'invalid-json' };
  }
}

const TIME_TAG = /\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g;
// The same timestamp written with angle brackets, which is how the word-level
// dialect of LRC marks each individual word.
const WORD_TIME_TAG = /<(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)>/g;
// Word markup is stripped whether or not it parsed, so a stamp in a dialect this
// parser does not read is dropped instead of being sung aloud as literal text.
// Demanding digits either side of the colon keeps ordinary text such as
// "a < b and c > d" intact.
const WORD_TIME_MARKUP = /<\s*\d{1,3}\s*:\s*\d{1,2}(?:[.:,]\d{1,3})?\s*>/g;

/**
 * Parses LRC into timed lines. Handles repeated timestamps on one line
 * ("[00:12.00][01:20.00] Same line"), which is common for repeated hooks, and
 * skips metadata tags such as [ar:...] or [length:...].
 *
 * Blank timed lines are kept on purpose: they are the instrumental gaps, and
 * the view highlights/scrolls through them like any other line.
 */
/**
 * Reads the word-level dialect of LRC, where every word carries its own
 * timestamp in angle brackets:
 *
 *   [00:12.00]<00:12.00>Never <00:12.50>gonna <00:13.00>give
 *
 * These are absolute like the line tags, and several words may share one, so a
 * chunk is split on whitespace and every word inherits its tag. Returns null
 * for ordinary LRC, which has no such markup.
 */
function parseWordTimings(text) {
  if (!text.includes('<')) return null;

  const words = [];
  let cursor = 0;
  let pending = null;

  WORD_TIME_TAG.lastIndex = 0;
  for (const tag of text.matchAll(WORD_TIME_TAG)) {
    const chunk = text.slice(cursor, tag.index).trim();
    if (chunk && pending !== null) {
      for (const piece of chunk.split(/\s+/)) words.push({ text: piece, time: pending });
    }

    const minutes = Number(tag[1]);
    const seconds = Number(tag[2].replace(':', '.'));
    pending = Number.isFinite(minutes) && Number.isFinite(seconds)
      ? Math.round((minutes * 60 + seconds) * 100) / 100
      : null;
    cursor = tag.index + tag[0].length;
  }

  const tail = text.slice(cursor).trim();
  if (tail && pending !== null) {
    for (const piece of tail.split(/\s+/)) words.push({ text: piece, time: pending });
  }

  return words.length > 0 ? words : null;
}

/** The seconds a `[mm:ss.xx]` tag marks, or null when it is not a time. */
function tagTime(tag) {
  if (!tag) return null;
  const minutes = Number(tag[1]);
  const seconds = Number(tag[2].replace(':', '.'));
  if (!Number.isFinite(minutes) || !Number.isFinite(seconds)) return null;
  return Math.round((minutes * 60 + seconds) * 100) / 100;
}

function parseLrc(synced) {
  const lines = [];

  for (const raw of String(synced || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;

    TIME_TAG.lastIndex = 0;
    const tags = [...line.matchAll(TIME_TAG)];
    if (tags.length === 0) continue;

    // In LRC the text follows the *last* timestamp on the line, and every
    // timestamp is an alternative start time for that same line.
    const body = line.slice(tags[tags.length - 1].index + tags[tags.length - 1][0].length);
    const words = parseWordTimings(body);
    const text = body.replace(WORD_TIME_MARKUP, ' ').replace(/\s+/g, ' ').trim();
    if (!text) continue;

    // Word-level marks are absolute, so they belong to the first timestamp on
    // the line. A repeated hook ("[00:12][01:20] Same words") has to have them
    // moved along with each repetition, or the second one is read as already
    // finished the moment it starts.
    const times = tags.map(tagTime).filter((time) => time !== null);
    if (times.length === 0) continue;
    const firstTime = times[0];

    for (const time of times) {
      const shift = time - firstTime;
      const shifted = words
        ? words.map((word) => ({ text: word.text, time: Math.round((word.time + shift) * 100) / 100 }))
        : null;
      lines.push({ time, text, ...(shifted ? { words: shifted } : {}) });
    }
  }

  return lines.sort((a, b) => a.time - b.time);
}

/**
 * How well a candidate's title matches what we asked for.
 * 2 = the same title, 1 = one contains the other, 0 = unrelated.
 * LRCLIB results are full of "(Official Video)" and "Artist - Title" variants;
 * matching on the title beats trusting duration alone, since an extended mix
 * can sit closer in length than the real song does.
 *
 * "Artist - Title" is the wanted title behind an artist prefix, and it counts
 * as the same title. The entry is named after the upload it was synced
 * against, not after a different version of the song, so it is the master the
 * lyrics actually belong to. Without this the entry named after the video the
 * listener is playing loses to the entry named after the release, and the
 * lyrics of that release sit a constant way behind the voice.
 */
function titleMatchScore(entry, wantedTitle) {
  const title = typeof entry === 'string' ? entry : String(entry?.trackName || '');
  const artist = typeof entry === 'string' ? '' : String(entry?.artistName || '');

  if (artist) {
    const prefix = `${artist} - `;
    if (title.toLowerCase().startsWith(prefix.toLowerCase())) {
      const score = plainTitleScore(title.slice(prefix.length).trim(), wantedTitle);
      if (score === 2) return 2;
    }

    const split = splitArtistTitle(wantedTitle);
    if (split) {
      if (artistMatches(artist, split.artist) && plainTitleScore(title, split.title) === 2) {
        return 2;
      }
      if (artistMatches(artist, split.title) && plainTitleScore(title, split.artist) === 2) {
        return 2;
      }
    }
  }

  return plainTitleScore(title, wantedTitle);
}

function plainTitleScore(candidateTitle, wantedTitle) {
  const left = sanitizeTitleForSearch(candidateTitle).toLowerCase();
  const right = sanitizeTitleForSearch(wantedTitle).toLowerCase();
  const leftCore = stripVariantTags(candidateTitle).toLowerCase();
  const rightCore = stripVariantTags(wantedTitle).toLowerCase();
  if (!left || !right) return 0;
  if (left === right || left === rightCore || (leftCore && rightCore && leftCore === rightCore)) return 2;
  if (left.includes(right) || right.includes(left)) return 1;
  if (leftCore && rightCore && (leftCore.includes(rightCore) || rightCore.includes(leftCore))) return 1;
  return 0;
}

// The name of an act, reduced to what can be compared: letters and digits
// only, so "LONOWN & Asenssia" and "lonown, asenssia" are one name.
const squeezeName = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * A title with its qualifiers kept, reduced to what can be compared.
 *
 * The qualifiers are what tell one version of a song from another, so they
 * cannot be taken off before the comparison: "Astray (Slowed)" and "Astray"
 * are not the same recording, and a search that hands back the second for
 * the first is handing back another song.
 */
const versionTitleKey = (value) => String(value || '')
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

/**
 * Whether an entry belongs to the act that was asked for.
 *
 * LRCLIB's search is fuzzy: "addiction slowed" comes back with a song called
 * "pretty girls like me (slowed)", and "Astray (Slowed)" comes back with
 * "Astray" by a band that has nothing to do with it. A title that merely
 * resembles the wanted one is not enough - the words of another song are
 * worse than no words at all, because they look right and are not.
 *
 * "LONOWN" and "LONOWN, Asenssia" are one act, and one name contains the
 * other, so they match. "Stady" and "alankklk" do not, and that is the whole
 * difference between the right sheet and the wrong one.
 */
function artistMatches(entryArtist, wantedArtist) {
  const left = squeezeName(entryArtist);
  const right = squeezeName(wantedArtist);
  if (!left && !right) return true;
  if (!left || !right) return false;
  return left === right || left.includes(right) || right.includes(left);
}

/**
 * The last timestamp in a synced sheet, in seconds.
 *
 * How far the sheet runs says how long the recording it belongs to is, which
 * is the one thing about an entry that can be checked rather than believed.
 * The tags are read directly: this runs over every candidate, and the sheet is
 * parsed in full only for the one that is picked.
 */
function lrcTagStats(synced) {
  const tags = /\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g;
  let span = 0;
  let count = 0;
  for (const match of String(synced || '').matchAll(tags)) {
    const time = Number(match[1]) * 60 + Number(match[2].replace(':', '.'));
    if (Number.isFinite(time)) {
      count += 1;
      if (time > span) span = time;
    }
  }
  return { span, count };
}

function lrcSpanSeconds(synced) {
  return lrcTagStats(synced).span;
}

/**
 * Whether an entry's own numbers can be believed.
 *
 * A sheet whose words run past the end of the recording it claims to be
 * belongs to an entry with broken metadata: its length is not a fact, and
 * trusting it picks the wrong master. Conversely, a real multi-line sheet
 * whose last timestamp stops before the halfway point of a long declared
 * duration is either truncated or stamped with a bogus inflated duration.
 */
function isConsistentEntry(entry, wantedDuration) {
  const declared = Number(entry?.duration) || 0;
  if (declared <= 0) return true;
  // A stub is only a stub if the track being played is not a stub too.
  if (declared < MIN_SONG_SECONDS && !(wantedDuration > 0 && wantedDuration < MIN_SONG_SECONDS)) return false;
  const { span, count } = lrcTagStats(entry.syncedLyrics);
  if (declared < span - 0.5) return false;
  if (count >= 5 && declared >= 100 && span > 0 && span < declared * 0.55) return false;
  return true;
}

/**
 * Picks the best hit from a search: synced first, then title, then duration.
 * With `syncedOnly`, entries without timed lyrics are skipped entirely, which
 * is how a cascade keeps descending instead of settling on unsynced text.
 */
function pickCandidate(results, wanted) {
  let usable = (Array.isArray(results) ? results : [])
    .filter((entry) => entry && !entry.instrumental && (entry.syncedLyrics || entry.plainLyrics));
  if (wanted.syncedOnly) usable = usable.filter((entry) => entry.syncedLyrics);
  if (usable.length === 0) return null;

  // Whose song this is. The title says which song, the artist says whose
  // take of it, and a fuzzy search hands back songs that only share the words
  // "slowed" or "astray".
  //
  // The title cannot be the only check: the qualifiers are stripped before
  // titles are compared, so "Astray (Slowed)" and "Astray" read the same and
  // the entry of a band that has nothing to do with it passes for the wanted
  // one. The artist is what tells the two apart.
  const embeddedSplit = splitArtistTitle(wanted.identityTitle || wanted.title);
  const onArtist = (entry) => {
    if (artistMatches(entry?.artistName, wanted.artist)) return true;
    if (embeddedSplit) {
      if (
        artistMatches(entry?.artistName, embeddedSplit.artist)
        && plainTitleScore(entry?.trackName, embeddedSplit.title) === 2
      ) {
        return true;
      }
      if (
        artistMatches(entry?.artistName, embeddedSplit.title)
        && plainTitleScore(entry?.trackName, embeddedSplit.artist) === 2
      ) {
        return true;
      }
    }
    return false;
  };
  const sameVersion = (entry) => {
    // "Artist - Title" is the title behind an artist prefix, and the entry is
    // named after the upload it was synced against.
    const title = String(entry?.trackName || '');
    const artist = String(entry?.artistName || '');
    const prefix = `${artist} - `;
    const bare = artist && title.toLowerCase().startsWith(prefix.toLowerCase())
      ? title.slice(prefix.length)
      : title;
    // The title as it was named, qualifiers and all: the qualifiers are what
    // tell one version of a song from another. The title a step searched for
    // has them stripped, and comparing against that would make "Astray" and
    // "Astray (Slowed)" the same song.
    return versionTitleKey(bare) === versionTitleKey(wanted.identityTitle || wanted.title);
  };
  let candidates = usable.filter((entry) => onArtist(entry) || sameVersion(entry));

  // When nothing belongs to the act, a length that fits is all that is left:
  // the words of another song are worse than no words, because they look
  // right and are not. A track whose length is unknown gets nothing, rather
  // than another act's lyrics.
  if (candidates.length === 0) {
    candidates = wanted.duration > 0
      ? usable.filter((entry) => Math.abs((Number(entry.duration) || 0) - wanted.duration) <= DURATION_TOLERANCE_SECONDS)
      : [];
  }

  // The last resort, after act and length both said nothing: a sheet titled
  // exactly the song being played, its qualifiers away. This is the upload
  // whose act LRCLIB has never heard of - a YouTube uploader or a mashup - and
  // every sheet on record belongs to a different take of the same song at a
  // different length, none of it within the tolerance. The words are still the
  // ones asked for, and the view already knows what to do with a differing
  // take: it scales a sheet that runs at another speed and remembers a
  // per-track correction for one that does not.
  //
  // When the playing length is known, only a sheet within the view's stretch
  // band (0.5×–1.5×) is taken - outside that band no control can line it up.
  // When the length is NOT yet known (blind lookup), we still take an exact
  // title match on the last resort: the view will attempt to stretch it once
  // the resolver reports the real length, and the per-track offset handles the
  // rest.
  //
  // ponytail: equality on the bare title cannot tell a duplicate-titled
  // different song apart when the act is unknown; the master-mismatch note and
  // the sync controls are how a listener who spots it recovers.
  if (candidates.length === 0) {
    if (wanted.duration > 0) {
      candidates = usable.filter((entry) => {
        const length = Number(entry.duration) || 0;
        return length > 0
          && length >= wanted.duration * 0.4
          && length <= wanted.duration * 1.5;
      });
    } else {
      candidates = usable;
    }
    candidates = candidates.filter(
      (entry) => titleMatchScore(entry, wanted.identityTitle || wanted.title) === 2
    );
  }

  if (candidates.length === 0) return null;
  usable = candidates;

  // The entries whose own numbers hold together. A search that returns none
  // of them is better served by the broken ones than by nothing.
  const consistent = usable.filter((entry) => isConsistentEntry(entry, wanted.duration));
  if (consistent.length > 0) usable = consistent;

  const wantedIsSpeed = isSpeedVariant(wanted.identityTitle, wanted.title);
  const entryIsSpeed = (entry) => isSpeedVariant(entry?.trackName, entry?.name, entry?.artistName);

  const nearDuration = wanted.duration > 0
    ? usable.filter((entry) => {
        if (wantedIsSpeed && !entryIsSpeed(entry)) return false;
        return Math.abs((Number(entry.duration) || 0) - wanted.duration) <= DURATION_TOLERANCE_SECONDS;
      })
    : [];

  const pool = nearDuration.length > 0 ? nearDuration : usable;

  return pool.sort((a, b) => {
    const synced = Number(Boolean(b.syncedLyrics)) - Number(Boolean(a.syncedLyrics));
    if (synced !== 0) return synced;
    const artistMatch = Number(onArtist(b)) - Number(onArtist(a));
    if (artistMatch !== 0) return artistMatch;
    const titled = titleMatchScore(b, wanted.title) - titleMatchScore(a, wanted.title);
    if (titled !== 0) return titled;
    if (!wanted.duration) return 0;

    // When a slowed/sped-up track falls back to canonical (non-variant) LRCLIB
    // sheets, sorting by closeness to the slowed duration picks corrupted
    // outlier uploads whose metadata duration was inflated (e.g. 243s instead
    // of 218s on a 211s LRC sheet). Prefer the canonical sheet whose declared
    // duration sits tightest above its actual LRC timestamp span.
    if (wantedIsSpeed && !entryIsSpeed(a) && !entryIsSpeed(b)) {
      const aSpan = lrcSpanSeconds(a.syncedLyrics);
      const bSpan = lrcSpanSeconds(b.syncedLyrics);
      if (aSpan > 0 && bSpan > 0 && Math.abs(aSpan - bSpan) <= 3) {
        const aGap = Math.max(0, (Number(a.duration) || 0) - aSpan);
        const bGap = Math.max(0, (Number(b.duration) || 0) - bSpan);
        if (Math.abs(aGap - bGap) > 1) return aGap - bGap;
      }
    }

    return Math.abs((Number(a.duration) || 0) - wanted.duration) - Math.abs((Number(b.duration) || 0) - wanted.duration);
  })[0];
}

function toResult(candidate, source, track) {
  if (!candidate) return { status: 'not-found' };
  if (candidate.instrumental) return { status: 'instrumental' };

  // The length of the recording these lyrics were written for. Compared with
  // the length actually playing, it reveals a slowed or sped-up version, whose
  // lyrics need time-scaling to stay lined up.
  const lrclibDuration = Number(candidate.duration) || 0;

  // Whether the two recordings really do run at different speeds. The view
  // needs this before it stretches anything: a length difference on its own is
  // not a speed difference.
  const speedVariant = resultSpeedVariant(track, candidate);

  const lines = parseLrc(candidate.syncedLyrics);
  if (lines.length > 0) {
    return { status: 'synced', source, lines, plain: null, instrumental: false, lrclibDuration, speedVariant };
  }

  const plain = String(candidate.plainLyrics || '').trim();
  if (plain) return { status: 'plain', source, lines: [], plain, instrumental: false, lrclibDuration, speedVariant };

  return { status: 'not-found' };
}

async function searchOnce(query) {
  const url = new URL(`${API_BASE}/search`);
  url.searchParams.set('q', query);

  const result = await schedule(() => requestJson(url.href));
  if (!result.found) return [];
  return Array.isArray(result.data) ? result.data : [];
}

/**
 * Walks LRCLIB from the most specific version of a track to the least.
 *
 * A slowed, sped-up or remixed upload is indexed under its own title, so the
 * tagged title is tried first and that hit is reported as a 'remix' match. Only
 * when the tagged search yields nothing timed does this fall back to the
 * canonical song, and only after both have failed does it settle for unsynced
 * text. The steps reuse each other's responses, so the cascade costs two
 * requests at most.
 */
async function lookup({ rawTitle, artist, cleanTitleValue, cleanArtistValue, duration, track }) {
  const allResults = [];
  const queried = new Set();
  const coreTitleValue = stripVariantTags(rawTitle);
  const split = splitArtistTitle(rawTitle) || (track?.matchedTitle ? splitArtistTitle(track.matchedTitle) : null);

  const runSearch = async (query) => {
    const q = String(query || '').trim();
    if (!q || queried.has(q.toLowerCase())) return [];
    queried.add(q.toLowerCase());
    const hits = await searchOnce(q);
    allResults.push(...hits);
    return hits;
  };

  // Step 1 - the tagged title, exactly as the file is named.
  // When rawTitle already embeds "Artist - Title" and track.artist is a third-party
  // YouTube uploader channel, don't append the uploader name to the FTS query.
  const uploaderDiffersFromEmbedded = Boolean(
    split && cleanArtistValue && !artistMatches(split.artist, cleanArtistValue)
  );
  const taggedQuery = uploaderDiffersFromEmbedded
    ? rawTitle
    : `${rawTitle} ${cleanArtistValue || artist}`.trim();
  const tagged = await runSearch(taggedQuery);
  const taggedSync = pickCandidate(tagged, { duration, title: rawTitle, identityTitle: rawTitle, artist: cleanArtistValue || artist, syncedOnly: true });
  if (taggedSync) {
    const matchedTaggedVersion = rawTitle !== coreTitleValue
      && String(taggedSync.trackName || '').trim() !== coreTitleValue;
    return { ...toResult(taggedSync, 'lrclib', track), match: matchedTaggedVersion ? 'remix' : 'standard' };
  }

  // Step 1b - if the exact upload is instrumental, respect that and don't
  // fall back to other versions of the song.
  const identityKey = versionTitleKey(rawTitle);
  const taggedInstrumental = tagged.find(entry =>
    entry.instrumental &&
    versionTitleKey(String(entry.trackName || '').trim()) === identityKey
  );
  if (taggedInstrumental) {
    return { ...toResult(taggedInstrumental, 'lrclib', track), match: 'remix' };
  }

  // Step 1c - if the track is a slowed/sped-up variant, search "<songTitle> slowed"
  // so pre-timed slowed sheets on LRCLIB (often indexed without the original artist
  // or without "+ reverb" / "(TikTok Version)") are found before canonical fallback.
  const speedKeyword = extractSpeedKeyword(rawTitle, track?.matchedTitle);
  if (speedKeyword) {
    const targetTitle = split ? split.title : coreTitleValue;
    const variantHits = await runSearch(`${targetTitle} ${speedKeyword}`);
    const speedPool = variantHits.filter((entry) =>
      entry
      && !entry.instrumental
      && entry.syncedLyrics
      && isSpeedVariant(entry.trackName, entry.name, entry.artistName)
      && isConsistentEntry(entry, duration)
      && plainTitleScore(entry.trackName, targetTitle) === 2
      && (duration === 0 || Math.abs((Number(entry.duration) || 0) - duration) <= DURATION_TOLERANCE_SECONDS)
    );
    if (speedPool.length > 0) {
      const bestSpeed = speedPool.sort(
        (a, b) => Math.abs((Number(a.duration) || 0) - duration) - Math.abs((Number(b.duration) || 0) - duration)
      )[0];
      return { ...toResult(bestSpeed, 'lrclib-search', track), match: 'remix' };
    }
  }

  // Step 2 - embedded "Artist - Title" from YouTube title, if present.
  if (split) {
    const splitHits = await runSearch(`${split.artist} ${split.title}`);
    const splitSync = pickCandidate(splitHits, {
      duration,
      title: split.title,
      identityTitle: rawTitle,
      artist: split.artist,
      syncedOnly: true
    });
    if (splitSync) return { ...toResult(splitSync, 'lrclib-search', track), match: 'standard' };
  }

  // Step 2b - the canonical song with cleaned artist + variant-stripped core title.
  const standard = await runSearch(`${cleanArtistValue} ${coreTitleValue}`);
  const standardSync = pickCandidate(standard, { duration, title: coreTitleValue, identityTitle: rawTitle, artist: cleanArtistValue, syncedOnly: true });
  if (standardSync) return { ...toResult(standardSync, 'lrclib-search', track), match: 'standard' };

  // Step 3 - core title only (and extracted title from "Artist - Title" if present).
  if (split) {
    const extractedOnly = await runSearch(split.title);
    const extractedSync = pickCandidate(extractedOnly, {
      duration,
      title: split.title,
      identityTitle: rawTitle,
      artist: split.artist,
      syncedOnly: true
    });
    if (extractedSync) return { ...toResult(extractedSync, 'lrclib-search', track), match: 'title-only' };
  }

  const titleOnly = await runSearch(coreTitleValue);
  const titleOnlySync = pickCandidate(titleOnly, { duration, title: coreTitleValue, identityTitle: rawTitle, artist: cleanArtistValue, syncedOnly: true });
  if (titleOnlySync) return { ...toResult(titleOnlySync, 'lrclib-search', track), match: 'title-only' };

  if (cleanTitleValue !== coreTitleValue) {
    const legacyTitleOnly = await runSearch(cleanTitleValue);
    const legacySync = pickCandidate(legacyTitleOnly, { duration, title: coreTitleValue, identityTitle: rawTitle, artist: cleanArtistValue, syncedOnly: true });
    if (legacySync) return { ...toResult(legacySync, 'lrclib-search', track), match: 'title-only' };
  }

  // Step 4 - relaxed duration match across all collected candidates.
  const relaxedPool = allResults.filter((entry) =>
    entry && !entry.instrumental && entry.syncedLyrics &&
    (duration === 0 || Math.abs((Number(entry.duration) || 0) - duration) <= DURATION_TOLERANCE_SECONDS * 2)
  );
  if (relaxedPool.length > 0) {
    const best = pickCandidate(relaxedPool, {
      duration,
      title: split ? split.title : coreTitleValue,
      identityTitle: rawTitle,
      artist: split ? split.artist : cleanArtistValue,
      syncedOnly: true
    });
    if (best) return { ...toResult(best, 'lrclib-search', track), match: 'relaxed' };
  }

  // Step 4b - Mashup / "Song A x Song B" fallback: search the primary song title.
  const mashupParts = splitMashupTitles(split ? split.title : coreTitleValue);
  for (const partTitle of mashupParts) {
    const partHits = await runSearch(partTitle);
    const partSync = pickCandidate(partHits, {
      duration,
      title: partTitle,
      identityTitle: partTitle,
      artist: split ? split.artist : cleanArtistValue,
      syncedOnly: true
    });
    if (partSync) return { ...toResult(partSync, 'lrclib-search', track), match: 'remix' };
  }

  // Step 5 - unsynced lyrics, preferring whichever search matched the title.
  const plain = pickCandidate(allResults, {
    duration,
    title: split ? split.title : coreTitleValue,
    identityTitle: rawTitle,
    artist: split ? split.artist : cleanArtistValue
  });
  if (plain) return { ...toResult(plain, 'lrclib-search', track), match: 'standard' };

  const instrumental = allResults.some((entry) => entry && entry.instrumental);
  if (instrumental) return { status: 'instrumental' };

  return { status: 'not-found' };
}

/**
 * Synced lyrics for a track. Resolves to
 * { status: 'synced' | 'plain' | 'instrumental' | 'not-found', ... } and never
 * throws: every outcome is a state the view can render.
 */
async function fetchLyrics(track) {
  const rawTitle = String(track?.title || '').trim();
  const artist = String(track?.artist || '').trim();

  // Fast path: if the title explicitly says instrumental/karaoke, don't search.
  // This covers uploads explicitly tagged as instrumental versions.
  if (/\b(?:instrumental|karaoke)\b|\binst\./i.test(rawTitle)) {
    return { status: 'instrumental', reason: 'title-indicates-instrumental' };
  }

  // The length of the stream that is actually playing. The search result's
  // duration describes the video the search found, and the resolver may have
  // landed on a different upload; matching the lyrics against a length that
  // is not playing picks the master of another recording, and the lines then
  // sit a constant way behind the voice.
  const duration = Number(track?.resolvedDuration) || Number(track?.duration) || 0;

  if (!rawTitle) return { status: 'not-found', reason: 'missing-title' };

  // Strip "(Slowed down)", "(Remastered)", "[Official Video]" and friends so the
  // match lands on the canonical title rather than a variant.
  const cleanTitleValue = cleanTitle(rawTitle);
  const cleanArtistValue = cleanLyricsArtist(artist);
  if (!cleanTitleValue) return { status: 'not-found', reason: 'missing-title' };

  // The raw title belongs in the key, not just the cleaned one: step 1 of the
  // cascade searches with the tag, so "(Slowed down)" and "(Sped Up)" of the
  // same song are genuinely different lookups and must not share an entry.
  const key = `${cleanArtistValue}|${cleanTitleValue}|${rawTitle}|${Math.round(duration)}`;
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.result;

  let result;
  try {
    result = await lookup({ rawTitle, artist, cleanTitleValue, cleanArtistValue, duration, track });
  } catch (error) {
    result = {
      status: 'error',
      reason: error?.name === 'RateLimited' ? 'rate-limited' : 'request-failed',
      message: error?.message || null
    };
  }

  // Only terminal outcomes are cached. A miss is final - lyrics do not appear
  // retroactively for a track, so caching it stops every toggle of the Lyrics
  // tab from re-hitting the API. A rate limit or a dropped connection is not
  // final, and caching one of those would pin the failure in place for the full
  // hour long after LRCLIB started answering again.
  const isTransient = result.status === 'error';
  if (!isTransient) {
    cache.set(key, { at: Date.now(), result });
    if (cache.size > 60) cache.delete(cache.keys().next().value);
  }

  return result;
}

module.exports = {
  fetchLyrics,
  parseLrc,
  parseWordTimings,
  pickCandidate,
  resultSpeedVariant,
  cleanTitle,
  cleanArtist,
  cleanLyricsArtist,
  stripVariantTags,
  splitArtistTitle,
  sanitizeTitleForSearch
};