// Checks the import rules for a single video link: which links are playlists,
// which videos are still live, and how a long recording is timed.
//
// Run: node scripts/verify-import.mjs

import assert from 'node:assert/strict';

import { formatTime } from '../src/services/formatTime.js';
import { detectSource, isYoutubeUrl, normalizeYoutubeUrl } from '../src/services/playlistParser.mjs';
import { describeImportFailure, IMPORT_FAILURE_MESSAGES } from '../src/services/ipcBridge.js';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { isPlaylistUrl, liveStateOf, normalizeVideoEntry } = require('../electron/playlistSources.js');

// A recording of a live broadcast is three hours long, and the time has to
// read as a time.
assert.strictEqual(formatTime(0), '0:00');
assert.strictEqual(formatTime(65), '1:05');
assert.strictEqual(formatTime(600), '10:00');
assert.strictEqual(formatTime(3599), '59:59');
assert.strictEqual(formatTime(3600), '1:00:00');
assert.strictEqual(formatTime(10965), '3:02:45');
assert.strictEqual(formatTime(-5), '0:00');
assert.strictEqual(formatTime('nonsense'), '0:00');

// A playlist link and a video link take different paths.
assert.strictEqual(isPlaylistUrl('https://www.youtube.com/playlist?list=PL123'), true);
assert.strictEqual(isPlaylistUrl('https://www.youtube.com/watch?v=abc&list=PL123'), false);
assert.strictEqual(isPlaylistUrl('https://youtu.be/abc'), false);
assert.strictEqual(isPlaylistUrl('https://www.youtube.com/shorts/abc'), false);
assert.strictEqual(isPlaylistUrl('https://soundcloud.com/artist/sets/weekly'), true);
assert.strictEqual(isPlaylistUrl('https://artist.bandcamp.com/track/something'), false);
assert.strictEqual(isPlaylistUrl(''), false);

// Still running, a recording of one, or an ordinary video.
assert.strictEqual(liveStateOf({ is_live: true }), 'live');
assert.strictEqual(liveStateOf({ live_status: 'is_live' }), 'live');
assert.strictEqual(liveStateOf({ live_status: 'is_upcoming' }), 'live');
assert.strictEqual(liveStateOf({ was_live: true }), 'recording');
assert.strictEqual(liveStateOf({ live_status: 'was_live' }), 'recording');
assert.strictEqual(liveStateOf({ live_status: 'not_live' }), 'normal');
assert.strictEqual(liveStateOf(undefined), 'normal');

// The duration of a recording is kept, and the track is resolved on demand.
const recording = normalizeVideoEntry({
  id: 'VJc8Nhc89rM',
  ie_key: 'Youtube',
  title: 'winter nights (everything reminds me of you)',
  uploader: 'dreamscape',
  duration: 10965,
  webpage_url: 'https://www.youtube.com/watch?v=VJc8Nhc89rM',
  thumbnails: [{ url: 'https://img/small.jpg' }, { url: 'https://img/big.jpg' }]
});
assert.strictEqual(recording.duration, 10965, 'a three hour recording keeps its length');
assert.strictEqual(recording.requiresFullAudio, true, 'the player resolves the audio on demand');
assert.strictEqual(recording.audioUrl, undefined, 'no stream URL is baked into the track');
assert.strictEqual(recording.cover, 'https://img/big.jpg', 'the largest thumbnail is the one to use');
assert.strictEqual(recording.id, 'yt:VJc8Nhc89rM', 'the id matches the other producers');

// A live broadcast has two addresses, and only one of them is the one the
// app speaks.
assert.strictEqual(
  normalizeYoutubeUrl('https://www.youtube.com/live/VJc8Nhc89rM'),
  'https://www.youtube.com/watch?v=VJc8Nhc89rM',
  'a live link is rewritten to the watch form'
);
assert.strictEqual(
  normalizeYoutubeUrl('https://www.youtube.com/live/VJc8Nhc89rM?si=tracking'),
  'https://www.youtube.com/watch?v=VJc8Nhc89rM',
  'the tracking parameter goes with it'
);
assert.strictEqual(
  normalizeYoutubeUrl('https://m.youtube.com/live/VJc8Nhc89rM'),
  'https://www.youtube.com/watch?v=VJc8Nhc89rM',
  'the mobile form is rewritten too'
);
assert.strictEqual(
  normalizeYoutubeUrl('https://www.youtube.com/watch?v=VJc8Nhc89rM'),
  'https://www.youtube.com/watch?v=VJc8Nhc89rM',
  'a watch link is left alone'
);
assert.strictEqual(
  normalizeYoutubeUrl('https://open.spotify.com/track/abc'),
  'https://open.spotify.com/track/abc',
  'a link that is not YouTube is left alone'
);
assert.strictEqual(normalizeYoutubeUrl(''), '', 'an empty link stays empty');

// The live form is a YouTube link, and it is not a lookalike domain.
assert.strictEqual(isYoutubeUrl('https://www.youtube.com/live/abc'), true);
assert.strictEqual(isYoutubeUrl('https://www.youtube.com/watch?v=abc'), true);
assert.strictEqual(isYoutubeUrl('https://youtu.be/abc'), true);
assert.strictEqual(isYoutubeUrl('https://www.youtube.com/shorts/abc'), true);
assert.strictEqual(isYoutubeUrl('https://www.youtube.com/@channel'), true);
assert.strictEqual(isYoutubeUrl('https://notyoutube.com/live/abc'), false,
  'a domain that merely ends in youtube is not YouTube');
assert.strictEqual(isYoutubeUrl('https://open.spotify.com/track/abc'), false);

// The import modal names the source from the link, so the live form has to be
// recognised as YouTube.
assert.strictEqual(detectSource('https://www.youtube.com/live/abc'), 'YouTube');
assert.strictEqual(detectSource('https://youtu.be/abc'), 'YouTube');
assert.strictEqual(detectSource('https://open.spotify.com/playlist/abc'), 'Spotify');
assert.strictEqual(detectSource('https://example.com/live/abc'), 'unknown');

// A failed import says why: the reason on its own is a code, and the message
// that came with it is what yt-dlp actually said.
assert.strictEqual(
  describeImportFailure({ reason: 'live-in-progress' }),
  IMPORT_FAILURE_MESSAGES['live-in-progress'],
  'a known reason reads as a sentence'
);
assert.strictEqual(
  describeImportFailure({ reason: 'live-in-progress', message: 'ERROR: Video unavailable' }),
  `${IMPORT_FAILURE_MESSAGES['live-in-progress']} (ERROR: Video unavailable)`,
  'the detail yt-dlp gave comes with it'
);
assert.strictEqual(
  describeImportFailure({ reason: 'something-new' }),
  'Import failed (something-new).',
  'an unknown reason still says which one'
);
assert.strictEqual(
  describeImportFailure({ reason: 'something-new', message: 'ERROR: private video' }),
  'Import failed (something-new). ERROR: private video',
  'and what came with it'
);
assert.ok(
  describeImportFailure({ reason: 'x', message: 'y'.repeat(400) }).length < 220,
  'a long yt-dlp message is cut short'
);

console.log('Import checks passed.');
