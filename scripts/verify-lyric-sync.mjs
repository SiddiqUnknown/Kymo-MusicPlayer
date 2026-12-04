// Checks the rules that keep the lyrics on the voice: where a line is
// highlighted, which way the sync controls move the text, when the lyrics are
// stretched, and how a repeated hook is timed.
//
// Run: node scripts/verify-lyric-sync.mjs

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { findActiveIndex, toAudioTime, toLyricsTime } from '../src/services/lyricTiming.js';
import { deriveWords } from '../src/services/lyricWords.js';
import { MASTER_MISMATCH_SECONDS, OFFSET_MAX_SECONDS, readOffset, shouldRecheck, storeOffset } from '../src/services/lyricSync.js';

const require = createRequire(import.meta.url);
const { parseLrc, pickCandidate, resultSpeedVariant, stripVariantTags, splitArtistTitle, cleanLyricsArtist } = require('../electron/lyricsService.js');

const lyrics = [
  { time: 10, text: 'first' },
  { time: 20, text: 'second' },
  { time: 30, text: 'third' }
];

// The offset moves the lyrics along the song. A positive offset shows them
// later, which is what the sync controls say they do: the line that belongs at
// 20s is highlighted once the audio has reached 20s + offset.
{
  const timing = (offset) => ({ ratio: 1, offset });

  assert.equal(findActiveIndex(lyrics, 20, timing(0)), 1, 'without an offset a line is highlighted on its own time');
  assert.equal(findActiveIndex(lyrics, 19.99, timing(0)), 0, 'and not a moment early');

  assert.equal(findActiveIndex(lyrics, 21.5, timing(1.5)), 1, 'a positive offset shows the lyrics later');
  assert.equal(findActiveIndex(lyrics, 21.49, timing(1.5)), 0, 'and the line before it holds out that long');

  assert.equal(findActiveIndex(lyrics, 18.5, timing(-1.5)), 1, 'a negative offset shows the lyrics earlier');
  assert.equal(findActiveIndex(lyrics, 18.49, timing(-1.5)), 0, 'and the line before it lets go that soon');
}

// Tapping a line has to land on that line, so the calibration is undone.
{
  for (const timing of [{ ratio: 1, offset: 0 }, { ratio: 1, offset: 1.5 }, { ratio: 0.83, offset: -2 }]) {
    for (const [index, line] of lyrics.entries()) {
      const audio = toAudioTime(line.time, timing);
      const now = toLyricsTime(audio, timing);
      const end = lyrics[index + 1] ? lyrics[index + 1].time : Infinity;
      assert.ok(now >= line.time - 1e-6 && now < end + 1e-6,
        `tapping ${line.text} lands on ${line.text} with ${JSON.stringify(timing)}`);
    }
  }
}

// A missing or half-built calibration must not take the lyrics down.
{
  assert.equal(toLyricsTime(12, undefined), 12);
  assert.equal(toLyricsTime(12, { ratio: NaN, offset: NaN }), 12);
  assert.equal(toLyricsTime(12, { ratio: 0.5, offset: undefined }), 6);
  assert.equal(toLyricsTime('nonsense', { ratio: 1, offset: 0 }), 0);
  assert.equal(findActiveIndex([], 10, { ratio: 1, offset: 0 }), -1);
}

// A repeated hook carries its own word timings: the second time it comes
// round, the words are still to be sung rather than already finished.
{
  const lines = parseLrc('[00:12.00][01:20.00]<00:12.00>Never <00:12.50>gonna <00:13.00>give');
  assert.equal(lines.length, 2);

  const [first, second] = lines;
  assert.equal(first.time, 12);
  assert.equal(second.time, 80);
  assert.deepEqual(first.words.map((word) => word.time), [12, 12.5, 13]);
  assert.deepEqual(second.words.map((word) => word.time), [80, 80.5, 81]);

  // Nothing of the second occurrence is sung before it starts.
  const sung = second.words.filter((word) => word.time <= 80.2);
  assert.equal(sung.length, 1, 'the repeated hook starts with only its first word sung');
}

// Ordinary LRC still lands on whole seconds, and the metadata tags are skipped.
{
  const lines = parseLrc('[ar:Someone]\n[00:05.50] First line\n[00:09.25] Second line');
  assert.deepEqual(lines.map((line) => [line.time, line.text]), [[5.5, 'First line'], [9.25, 'Second line']]);
}

// Another act's song is not this song.
//
// LRCLIB's search is fuzzy: "addiction slowed" comes back with "pretty girls
// like me (slowed)", and "Astray (Slowed)" comes back with "Astray" by a band
// that has nothing to do with it. The words of another song look right and
// are not, so an entry whose artist is a different act is not used.
{
  const sheet = (trackName, artistName, duration, first) => ({
    trackName,
    artistName,
    duration,
    instrumental: false,
    syncedLyrics: `[00:05.00] ${first}\n[03:20.00] last`
  });

  const picked = pickCandidate([
    sheet('Astray', 'CRi, Half Moon Run', 233, 'You can hear the engines'),
    sheet('Astray (Slowed)', 'UDIENNX', 130, 'I am running in the dark')
  ], { duration: 130, title: 'Astray (Slowed)', artist: 'UDIENNX', syncedOnly: true });

  assert.equal(picked.artistName, 'UDIENNX', 'the entry of the act that is playing wins');
}
{
  const sheet = (trackName, artistName, duration) => ({
    trackName,
    artistName,
    duration,
    instrumental: false,
    syncedLyrics: '[00:05.00] a\n[03:20.00] b'
  });

  const picked = pickCandidate([
    sheet('addiction (Slowed)', 'LONOWN, Asenssia', 233),
    sheet('addiction (Slowed)', 'CRi', 233)
  ], { duration: 233, title: 'addiction (Slowed)', artist: 'LONOWN', syncedOnly: true });

  assert.ok(/LONOWN/.test(picked.artistName), 'an act whose name contains the one asked for is the same act');
}

// When nothing belongs to the act, a length that fits is all that is left: the
// words of another song are worse than no words, and a length that does not
// fit is a song of its own.
{
  const sheet = (trackName, artistName, duration, first) => ({
    trackName,
    artistName,
    duration,
    instrumental: false,
    syncedLyrics: `[00:05.00] ${first}\n[03:20.00] last`
  });

  const canonical = sheet('Astray', 'CRi, Half Moon Run', 233, 'You can hear the engines');

  // The slowed take of an act LRCLIB does not index ("Astray (Slowed)" by a
  // YouTube uploader): no sheet sits within the tolerance of the playing
  // length, and the act of the sheets on record is not who is asking. The
  // sheets are still titled the song itself, so the words are the ones wanted
  // - a different take of the same song, which the view matches up.
  assert.ok(
    pickCandidate([canonical], { duration: 291, title: 'Astray (Slowed)', identityTitle: 'Astray (Slowed)', artist: 'UDIENNX', syncedOnly: true }),
    'the song\u2019s own sheet is shown when the act is unknown and the take is a speed the view can stretch'
  );

  // A take the stretch cannot carry (1.79x of the sheet) leaves nothing on
  // screen: words that no control can line up are words that look right.
  assert.equal(
    pickCandidate([canonical], { duration: 130, title: 'Astray (Slowed)', identityTitle: 'Astray (Slowed)', artist: 'UDIENNX', syncedOnly: true }),
    null,
    'a sheet outside the stretch band is not shown even when the title matches'
  );

  // A track whose length is not known yet can still find a sheet if the
  // title matches exactly: the view will stretch/offset once the real
  // length arrives. (Old behaviour: blind lookup got nothing.)
  assert.ok(
    pickCandidate([canonical], { duration: 0, title: 'Astray (Slowed)', identityTitle: 'Astray (Slowed)', artist: 'UDIENNX', syncedOnly: true }),
    'a blind lookup takes the exact title match and defers stretch to the view'
  );

  // A different song is not anybody's answer, take or no take.
  assert.equal(
    pickCandidate([{ ...canonical, trackName: 'pretty girls like me' }], { duration: 291, title: 'Astray (Slowed)', identityTitle: 'Astray (Slowed)', artist: 'UDIENNX', syncedOnly: true }),
    null,
    'a different song titled otherwise is not shown'
  );
}

// The mashup case: the act on record is a YouTube uploader, none of the sheets
// sits within the tolerance of a slowed playing length, and the master owes
// its title to the song rather than to the take.
{
  const sheet = (trackName, artistName, duration) => ({
    trackName,
    artistName,
    duration,
    instrumental: false,
    syncedLyrics: '[00:05.00] a\n[03:20.00] b'
  });

  const wanted = {
    duration: 251,
    title: 'brooklynbloodpop x vacation bible school',
    identityTitle: 'brooklynbloodpop x vacation bible school (slowed)',
    artist: 'alankklk',
    syncedOnly: true
  };

  const picked = pickCandidate(
    [
      sheet('Brooklynbloodpop! x Vacation bible school', 'Stady', 193),
      sheet('MY JEALOUSY HARDTEKK - Super Slowed', 'ovg!', 193)
    ],
    wanted
  );
  assert.ok(/Brooklynbloodpop/.test(picked?.trackName || ''),
    'the sheet titled the song beats one that merely shares the search results');
}

// The karaoke glow has to land on the voice, not after it.
//
// A sheet without word timings only says when a line starts, so the words have
// to be placed inside it. The gap to the next line is mostly the pause after
// the words, and spreading them over all of it left the glow trailing the
// singing by seconds.
{
  const line = { time: 10, text: 'Addicted to you' };
  const words = deriveWords(line, 14);
  const last = words.at(-1);

  assert.ok(last.time < 14, 'the last word is lit before the next line starts');
  assert.ok(last.time - line.time <= 1.6, 'a short line is not spread over the whole gap');
  assert.ok(words[0].time === 10, 'the first word is lit when the line starts');

  // A long gap is still the ceiling, never the length of the line.
  const short = deriveWords({ time: 0, text: 'Addicted to you' }, 20);
  assert.ok(short.at(-1).time < 2, 'a short line in a long gap finishes early');

  // A line that needs the whole gap gets it.
  const long = deriveWords({ time: 0, text: 'aaaa '.repeat(16).trim() }, 3);
  assert.ok(Math.abs(long.at(-1).time - 3) < 0.3, 'a long line fills the gap it has');

  // A sheet with real word timings keeps them: they are the accurate ones.
  const timed = {
    time: 10,
    text: 'Never gonna give',
    words: [{ text: 'Never', time: 10 }, { text: 'gonna', time: 10.5 }]
  };
  assert.deepEqual(deriveWords(timed, 14), timed.words);

  // A slow song / ballad with a long gap spreads words naturally across the musical phrase,
  // instead of rushing through all words at conversational speed in the first 1-2 seconds.
  const ballad = deriveWords({ time: 20, text: 'Saat engkau tertidur, aku pergi menghibur' }, 30.7);
  const balladLast = ballad.at(-1);
  assert.ok(balladLast.time - 20 >= 4.5, 'a ballad line does not rush the last word into the first two seconds');
  assert.ok(balladLast.time < 30.7, 'and the last word finishes before the next line begins');
}

// A master whose own numbers do not hold together is not a master.
//
// One such entry on LRCLIB claims 108 seconds for a recording whose lyrics run
// past 200. Picking it left the lyrics stretched to twice their speed, and
// the length it claims is what decides that stretch.
{
  const entry = (trackName, artistName, duration, lrc) => ({
    trackName,
    artistName,
    duration,
    instrumental: false,
    syncedLyrics: lrc
  });

  const longLrc = '[00:05.00] first\n[03:20.00] last';
  const picked = pickCandidate([
    entry('Song', 'Artist', 108, longLrc),
    entry('Song', 'Artist', 234, longLrc)
  ], { duration: 0, title: 'Song', syncedOnly: true });

  assert.equal(picked.duration, 234, 'the entry whose length holds together wins');
}

// A stub is not a song.
{
  const picked = pickCandidate([
    { trackName: 'Song', artistName: 'Artist', duration: 3, instrumental: false, syncedLyrics: '[00:00.10] a\n[00:02.00] b' },
    { trackName: 'Song', artistName: 'Artist', duration: 210, instrumental: false, syncedLyrics: '[00:05.00] a\n[03:20.00] b' }
  ], { duration: 0, title: 'Song', syncedOnly: true });

  assert.equal(picked.duration, 210, 'a three second entry is not a song');
}

// With no length to go by, the shortest entry must not win.
{
  const picked = pickCandidate([
    { trackName: 'Song', artistName: 'Artist', duration: 90, instrumental: false, syncedLyrics: '[00:05.00] a\n[01:20.00] b' },
    { trackName: 'Song', artistName: 'Artist', duration: 210, instrumental: false, syncedLyrics: '[00:05.00] a\n[03:20.00] b' }
  ], { duration: 0, title: 'Song', syncedOnly: true });

  assert.equal(picked.duration, 90, 'the order the search came back in decides, not the length');
}

// The lyrics have to be looked up again once the real length is known, and a
// lookup that ran blind is the case that needs it most.
{
  assert.equal(shouldRecheck(0, 233.5), true, 'a lookup without a length is checked again');
  assert.equal(shouldRecheck(233.5, 233.5), false, 'the same length needs no second look');
  assert.equal(shouldRecheck(233.5, 234.5), false, 'a difference the noise of a length explains is not a new recording');
  assert.equal(shouldRecheck(224, 233.5), true, 'a length this far off is another recording');
  assert.equal(shouldRecheck(0, 0), false, 'nothing to check against');
  assert.ok(MASTER_MISMATCH_SECONDS <= 5, 'the noise band around a length stays small');
}

// Which master of a song the lyrics are taken from.
//
// LRCLIB holds several recordings of the same song, each with its own timing,
// and the entry named after the video the listener is playing has to win over
// the entry named after the release. Otherwise the lines belong to the release
// and sit a constant way behind the voice for the whole song.
{
  const entry = (trackName, artistName, duration, first) => ({
    trackName,
    artistName,
    duration,
    instrumental: false,
    syncedLyrics: `[00:${String(first).padStart(2, '0')}.00] line`
  });

  const picked = pickCandidate([
    entry('everything u are', 'Hindia', 237, 12.33),
    entry('Hindia - everything u are', 'Hindia', 236, 12.01)
  ], { duration: 236.3, title: 'everything u are', syncedOnly: true });

  assert.equal(picked.trackName, 'Hindia - everything u are',
    'the master that matches the playing length wins');
  assert.equal(picked.duration, 236);
}

// A version of the song is not the song: an extended mix that happens to sit
// closer in length must not win over the song itself.
{
  const picked = pickCandidate([
    { trackName: 'Song (Extended Mix)', artistName: 'Artist', duration: 205, instrumental: false, syncedLyrics: '[00:01.00] line' },
    { trackName: 'Song', artistName: 'Artist', duration: 210, instrumental: false, syncedLyrics: '[00:01.00] line' }
  ], { duration: 210, title: 'Song', syncedOnly: true });

  assert.equal(picked.trackName, 'Song');
}

// A recording this far off in length is another take of the song, and the
// lyrics of another take cannot line up with this one.
{
  const picked = pickCandidate([
    { trackName: 'Song', artistName: 'Artist', duration: 240, instrumental: false, syncedLyrics: '[00:01.00] line' },
    { trackName: 'Song', artistName: 'Artist', duration: 180, instrumental: false, syncedLyrics: '[00:01.00] line' }
  ], { duration: 240, title: 'Song', syncedOnly: true });

  assert.equal(picked.duration, 240, 'the master of the recording that is playing wins');
}

// The manual correction: it has to reach far enough for a lyric video whose
// intro runs past the ten seconds the old range allowed, and it has to
// survive a change of title.
{
  const store = new Map();
  globalThis.window = {
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: (key) => store.delete(key)
    }
  };

  const track = { id: 'abc123', title: 'Song', artist: 'Artist' };

  assert.equal(readOffset(track), 0, 'a track with no correction reads as no correction');

  storeOffset(track, 12.5);
  assert.equal(readOffset(track), 12.5, 'the correction is remembered');
  assert.equal(readOffset({ ...track, title: 'Song (Official Video)' }), 12.5,
    'a new title does not throw the correction away');

  storeOffset(track, 999);
  assert.equal(readOffset(track), OFFSET_MAX_SECONDS, 'the correction cannot run past the range');
  assert.ok(OFFSET_MAX_SECONDS >= 30, 'a long intro has to fit in the range');

  // A correction made under the old key is still found, and moved to the new one.
  store.set('siddtify.lyrics.offset.v2.legacy123|Legacy Song', '-2');
  assert.equal(readOffset({ id: 'legacy123', title: 'Legacy Song' }), -2,
    'a correction stored under the old key is not lost');
  assert.equal(readOffset({ id: 'legacy123', title: 'Another Title' }), -2,
    'and it survives the next title change');

  delete globalThis.window;
}

// Which name carries the version tag decides whether the lyrics get stretched.
//
// A slowed or sped-up recording whose titles say nothing about it was never
// stretched: the tag can live on the artist of the LRCLIB entry ("sped up +
// slowed" is an indexed act) or on the title of the upload the resolver is
// really playing, which the playlist title the user sees does not carry.
{
  const entry = (trackName, artistName) => ({ trackName, artistName, name: trackName });

  assert.equal(
    resultSpeedVariant({ title: 'Best Part', artist: 'Daniel Caesar' }, entry('Best Part', 'sped up + slowed')),
    true,
    'the tag on the entry artist marks a speed variant'
  );
  assert.equal(
    resultSpeedVariant(
      { title: 'Best Part', artist: 'Daniel Caesar', matchedTitle: 'Best Part (Slowed) Lyrics' },
      entry('Best Part', 'Daniel Caesar')
    ),
    true,
    'the tag on the resolved upload title marks a speed variant'
  );
  assert.equal(
    resultSpeedVariant(
      { title: 'Best Part (Slowed)', artist: 'Daniel Caesar' },
      entry('Best Part', 'Daniel Caesar')
    ),
    true,
    'the tag on the title the app was asked about still counts'
  );
  assert.equal(
    resultSpeedVariant({ title: 'Best Part', artist: 'Daniel Caesar' }, entry('Best Part', 'Daniel Caesar')),
    false,
    'a recording with no tag anywhere is not marked as a variant'
  );
  assert.equal(
    resultSpeedVariant({ title: 'ecstacy (slowed)', artist: 'SUICIDAL-IDOL' }, entry('ecstacy (slowed)', 'SUICIDAL-IDOL')),
    false,
    'when both the track and the matched LRCLIB sheet are already slowed, no second stretch is applied'
  );
}

// YouTube search results for slowed + reverb, TikTok edits, and mixes:
// unbracketed variant words and embedded "Artist - Title" with a third-party
// uploader channel must still match the canonical song on LRCLIB.
{
  assert.equal(stripVariantTags('Lil Peep - Nuts (TikTok Version) Slowed'), 'Lil Peep - Nuts');
  assert.equal(stripVariantTags('Rumah Ke Rumah - Slowed + Reverb'), 'Rumah Ke Rumah');
  assert.equal(stripVariantTags('One More Time - Extended Mix'), 'One More Time');
  assert.equal(cleanLyricsArtist('Hindia - Topic'), 'Hindia');
  assert.equal(cleanLyricsArtist('HindiaVEVO'), 'Hindia');
  assert.deepEqual(
    splitArtistTitle('Lil Peep - Nuts (TikTok Version) Slowed'),
    { artist: 'Lil Peep', title: 'Nuts' }
  );

  const canonicalNuts = {
    trackName: 'Nuts',
    artistName: 'Lil Peep',
    duration: 85,
    instrumental: false,
    syncedLyrics: '[00:05.00] first\n[01:20.00] last'
  };
  const unrelatedSong = {
    trackName: 'Some Other Track',
    artistName: 'Other Artist',
    duration: 115,
    instrumental: false,
    syncedLyrics: '[00:05.00] wrong\n[01:50.00] last'
  };

  const pickedEmbedded = pickCandidate(
    [unrelatedSong, canonicalNuts],
    {
      duration: 115,
      title: 'Lil Peep - Nuts (TikTok Version) Slowed',
      identityTitle: 'Lil Peep - Nuts (TikTok Version) Slowed',
      artist: 'Jalão Tetha Sujah',
      syncedOnly: true
    }
  );
  assert.equal(pickedEmbedded?.trackName, 'Nuts');
  assert.equal(pickedEmbedded?.artistName, 'Lil Peep');

  const canonicalHindia = {
    trackName: 'Rumah Ke Rumah',
    artistName: 'Hindia',
    duration: 237,
    instrumental: false,
    syncedLyrics: '[00:10.00] menepi\n[03:50.00] pulang'
  };
  const pickedUnbracketedSlowed = pickCandidate(
    [canonicalHindia],
    {
      duration: 285,
      title: 'Rumah Ke Rumah - Slowed + Reverb',
      identityTitle: 'Rumah Ke Rumah - Slowed + Reverb',
      artist: 'Indo Sad Vibes',
      syncedOnly: true
    }
  );
  assert.equal(pickedUnbracketedSlowed?.trackName, 'Rumah Ke Rumah');
}

console.log('Lyric sync checks passed.');
