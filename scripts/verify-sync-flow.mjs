// Runs the app's own lyrics path for the tracks the listener played, the way
// App.js builds them, and reports what the view would end up showing.
//
// The flow being reproduced:
//   1. App.js builds the track for the "Good Evening" grid out of the listen
//      history, the library and the id (cover, source page, duration).
//   2. LyricsView looks the lyrics up with that track - blind when the track
//      has no length of its own.
//   3. The resolver reports the length of the stream that is really playing.
//   4. LyricsView looks them up again against that length.
//   5. The view stretches the lyrics by lrclibDuration / audioDuration.

import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const { fetchLyrics } = require('../electron/lyricsService.js');
const { youtubeThumbnail, youtubeWatchUrl } = require('../src/services/coverLookup.js');

const dir = 'C:/Users/siddi/AppData/Roaming/SiddTify/';
const history = JSON.parse(fs.readFileSync(dir + 'listen_history.json', 'utf8'));
const library = JSON.parse(fs.readFileSync(dir + 'playlists.json', 'utf8'));
const resolved = JSON.parse(fs.readFileSync(dir + 'resolved_streams.json', 'utf8')).entries;

// The same key the main process uses for the resolved stream cache.
const normalizeCacheKey = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const keyOf = (track) => `${normalizeCacheKey(track.sourcePageUrl || track.title)}|${normalizeCacheKey(track.artist)}`;

// The track App.js builds for the grid: the history entry, the song the
// library holds for it, and what the id alone gives.
function buildGridTrack(play) {
  let known = null;
  for (const pl of library.playlists || []) {
    for (const s of pl.songs || []) if (s.id === play.id && s.cover) known = s;
  }
  const track = {
    id: play.id,
    title: play.title,
    artist: play.artist,
    cover: known?.cover || youtubeThumbnail(play.id),
    sourcePageUrl: known?.sourcePageUrl || youtubeWatchUrl(play.id)
  };
  if (known?.duration) track.duration = known.duration;
  return track;
}

const AUTO_RATIO_THRESHOLD = 0.03;
const SPEED_MIN = 0.5;
const SPEED_MAX = 1.5;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

for (const play of history.played) {
  const track = buildGridTrack(play);

  // What the resolver settled on for this track.
  const entry = resolved[keyOf(track)];
  const playing = entry?.durationSeconds || 0;

  // 1. the first lookup, blind when the track has no length of its own
  const first = await fetchLyrics(track);
  const firstDuration = Number(track.resolvedDuration) || Number(track.duration) || 0;

  // 2. the lookup that runs once the length of the playing stream is known
  const wanted = { ...track, resolvedDuration: playing };
  const second = playing && Math.abs(playing - firstDuration) >= 3
    ? await fetchLyrics(wanted)
    : null;

  // The view sees 'ready' (lyricsFromResult); the raw lookup says 'synced'.
  const final = second && ['synced', 'plain', 'instrumental'].includes(second.status) ? second : first;
  const lrclib = Number(final.lrclibDuration) || 0;
  const ratio = lrclib && playing ? lrclib / playing : 1;
  const applied = Boolean(final.speedVariant) && Math.abs(ratio - 1) >= AUTO_RATIO_THRESHOLD
    && ratio >= SPEED_MIN && ratio <= SPEED_MAX;
  const finalRatio = applied ? ratio : 1;

  // How far the last line of the sheet is from the end of the audio: the gap
  // the outro fills. A sheet that runs past the audio is the wrong sheet.
  const last = final.lines?.length ? final.lines[final.lines.length - 1].time : null;

  console.log(JSON.stringify({
    song: `${play.title} / ${play.artist}`.slice(0, 40),
    trackDur: track.duration ?? null,
    playing,
    first: first.status === 'ready' ? `${first.match}/${first.lrclibDuration}` : first.status,
    recheck: second ? (second.status === 'ready' ? `${second.match}/${second.lrclibDuration}` : second.status) : 'none',
    final: final.status === 'ready' ? `${final.match}/${final.lrclibDuration}` : final.status,
    lastLine: last,
    ratio: +finalRatio.toFixed(3),
    stretched: applied
  }));

  await sleep(1300);
}
