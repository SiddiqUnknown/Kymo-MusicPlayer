// Checks the import rules for a single video link: which links are playlists,
// which videos are still live, and how a long recording is timed.
//
// Run: node scripts/verify-import.mjs

import assert from 'node:assert/strict';

import { formatTime } from '../src/services/formatTime.js';
import {
  buildSharePayload,
  extractKymoPlaylistId,
  isKymoShareCandidate,
  isKymoShareUrl,
  kymoShareUrl,
  playlistShareFingerprint
} from '../src/services/kymoShare.js';
import { detectSource, extractImportUrls, isYoutubeUrl, normalizeSpotifyPlaylist, normalizeYoutubeUrl } from '../src/services/playlistParser.mjs';
import { describeImportFailure, IMPORT_FAILURE_MESSAGES, parsePlaylist } from '../src/services/ipcBridge.js';
import { addSongsToPlaylist, findPlaylistBySourceUrl, refreshImportedPlaylist } from '../src/services/library.js';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { isPlaylistUrl, liveStateOf, normalizeVideoEntry, normalizeWebApiTrack } = require('../electron/playlistSources.js');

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

// Spotify track objects wrapped under { track: { ... } } unwrap cleanly without array wrapping,
// and Web API track durations arrive in ms and normalize to seconds.
{
  const nextData = {
    props: {
      pageProps: {
        state: {
          data: {
            entity: {
              name: 'Wrapped Test',
              trackList: [
                {
                  track: {
                    uri: 'spotify:track:w1',
                    name: 'Unwrapped Song',
                    artists: [{ name: 'Unwrapped Artist' }],
                    duration: 185000
                  }
                }
              ]
            }
          }
        }
      }
    }
  };
  const wrapped = normalizeSpotifyPlaylist({
    playlistId: 'pl1',
    embedHtml: `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script>`
  });
  assert.strictEqual(wrapped.tracks.length, 1);
  assert.strictEqual(wrapped.tracks[0].title, 'Unwrapped Song');
  assert.strictEqual(wrapped.tracks[0].duration, 185);

  const webTrack = normalizeWebApiTrack({
    id: 'w2',
    name: 'API Song',
    artists: [{ name: 'API Artist' }],
    duration_ms: 245000,
    album: { name: 'A', images: [{ url: 'https://img/big.jpg', width: 640 }] }
  });
  assert.strictEqual(webTrack.duration, 245, 'Spotify Web API duration_ms is normalized to seconds');
}

// Re-importing or syncing a Spotify playlist matches across ?si= tracking tokens
// and replaces truncated tracks in-place without duplicating the playlist.
{
  const existing = [{
    id: 'imported-1',
    createdAt: 1000,
    name: 'Cid sad',
    source: 'Spotify',
    sourceUrl: 'https://open.spotify.com/playlist/37i9dQZF1DX0XUsuxWHRQd?si=oldtoken',
    tracksTruncated: true,
    sourceTrackLimit: 100,
    songs: [{ id: 't1', title: 'Old' }]
  }];

  const found = findPlaylistBySourceUrl(
    existing,
    'https://open.spotify.com/playlist/37i9dQZF1DX0XUsuxWHRQd?si=newtoken'
  );
  assert.strictEqual(found?.id, 'imported-1', 'matches Spotify playlist regardless of ?si query param');

  const refreshed = refreshImportedPlaylist(existing, 'imported-1', {
    name: 'Cid sad',
    owner: 'Cid',
    description: 'Full list',
    source: 'Spotify',
    via: 'spotify-web-player',
    trackTotal: 150,
    tracksTruncated: false,
    sourceTrackLimit: null,
    songs: [{ id: 't1', title: 'Song 1' }, { id: 't2', title: 'Song 2' }]
  }, 'https://open.spotify.com/playlist/37i9dQZF1DX0XUsuxWHRQd');

  assert.strictEqual(refreshed.playlists.length, 1);
  assert.strictEqual(refreshed.playlist.id, 'imported-1');
  assert.strictEqual(refreshed.playlist.createdAt, 1000);
  assert.strictEqual(refreshed.playlist.tracksTruncated, false);
  assert.strictEqual(refreshed.playlist.songs.length, 2);
}

// Multi-URL extraction: normalizes /shorts/, /live/, youtu.be, m.youtube.com, and deduplicates.
{
  const pasted = `
    https://youtu.be/abc12345678?si=one
    https://www.youtube.com/watch?v=abc12345678&si=two
    https://m.youtube.com/shorts/def87654321?feature=share,
    https://www.youtube.com/live/ghi11112222?si=live
    not-a-url
    https://open.spotify.com/playlist/37i9dQZF1DX0XUsuxWHRQd
  `;
  const urls = extractImportUrls(pasted);
  assert.deepStrictEqual(urls, [
    'https://www.youtube.com/watch?v=abc12345678',
    'https://www.youtube.com/watch?v=def87654321',
    'https://www.youtube.com/watch?v=ghi11112222',
    'https://open.spotify.com/playlist/37i9dQZF1DX0XUsuxWHRQd'
  ]);
  assert.deepStrictEqual(extractImportUrls('   '), []);
}

// addSongsToPlaylist: appends multiple videos immutably, deduplicates, sanitizes, and sets cover.
{
  const initial = [{ id: 'pl-asmr', name: 'ASMR Tidur', description: '', songs: [{ id: 'yt:a', title: 'Existing', artist: 'Ch' }] }];
  const incoming = [
    { id: 'yt:a', title: 'Duplicate Existing', artist: 'Ch', cover: 'https://img/a.jpg' },
    {
      id: 'yt:b',
      title: 'Rain Sounds',
      artist: 'ASMR',
      cover: 'https://img/b.jpg',
      audioUrl: 'https://rr1.googlevideo.com/videoplayback?expire=9999999999&itag=140',
      fullLength: true
    },
    { id: 'yt:b', title: 'Duplicate Batch', artist: 'ASMR', cover: 'https://img/b2.jpg' },
    { id: 'yt:c', title: 'Whispering', artist: 'ASMR', cover: 'https://img/c.jpg' }
  ];

  const result = addSongsToPlaylist(initial, 'pl-asmr', incoming);
  assert.strictEqual(result.addedCount, 2);
  assert.strictEqual(result.skippedCount, 2);
  assert.strictEqual(initial[0].songs.length, 1, 'original playlist array must not be mutated');
  assert.strictEqual(result.playlist.songs.length, 3);
  assert.strictEqual(result.playlist.cover, 'https://img/b.jpg', 'adopts first added song cover when playlist has none');
  assert.strictEqual(result.playlist.songs[1].audioUrl, null, 'strips ephemeral googlevideo URL on batch add');
}

// Kymo playlist sharing: ID extraction, source detection, URL normalization, deduplication,
// payload sanitization, and deterministic change fingerprinting.
{
  assert.strictEqual(extractKymoPlaylistId('https://kymo-share.kymo-music.workers.dev/p/AbC123_xyz'), 'AbC123_xyz');
  assert.strictEqual(extractKymoPlaylistId('https://kymo-share.kymo-music.workers.dev/p/AbC123_xyz/?ref=share'), 'AbC123_xyz');
  assert.strictEqual(extractKymoPlaylistId('https://kymo-share.kymo-music.workers.dev/api/playlists/AbC123_xyz/'), 'AbC123_xyz');
  assert.strictEqual(extractKymoPlaylistId('kymo-share.kymo-music.workers.dev/p/AbC123_xyz'), 'AbC123_xyz');
  assert.strictEqual(extractKymoPlaylistId('kymo://playlist/AbC123_xyz?from=web'), 'AbC123_xyz');
  assert.strictEqual(extractKymoPlaylistId('https://kymo-share.kymo-music.workers.dev/p/short'), null, 'IDs under 6 chars are rejected');
  assert.strictEqual(extractKymoPlaylistId('https://evil-kymo-share.kymo-music.workers.dev/p/AbC123_xyz'), null, 'lookalike hosts are rejected');
  assert.strictEqual(extractKymoPlaylistId('https://kymo-share.kymo-music.workers.dev/p/AbC123_xyz/extra'), null, 'extra path segments are rejected');
  assert.strictEqual(isKymoShareUrl('kymo://playlist/AbC123_xyz'), true);
  assert.strictEqual(isKymoShareUrl('https://example.com/p/AbC123_xyz'), false);
  assert.strictEqual(isKymoShareCandidate('https://kymo-share.kymo-music.workers.dev/p/abc'), true);
  assert.strictEqual(isKymoShareCandidate('kymo://playlist/abc'), true);
  assert.strictEqual(isKymoShareCandidate('https://evil-kymo-share.kymo-music.workers.dev/p/abc'), false);
  assert.deepStrictEqual(
    await parsePlaylist('https://kymo-share.kymo-music.workers.dev/p/abc'),
    { success: false, reason: 'invalid-kymo-link' },
    'malformed Kymo links fail cleanly with invalid-kymo-link instead of hitting bridge'
  );

  assert.strictEqual(detectSource('https://kymo-share.kymo-music.workers.dev/p/AbC123_xyz'), 'Kymo');
  assert.strictEqual(detectSource('kymo://playlist/AbC123_xyz'), 'Kymo');

  const extractedKymo = extractImportUrls(`
    kymo-share.kymo-music.workers.dev/p/AbC123_xyz
    https://kymo-share.kymo-music.workers.dev/api/playlists/AbC123_xyz?utm=1
    kymo://playlist/AbC123_xyz/
    https://kymo-share.kymo-music.workers.dev/p/Second_999
  `);
  assert.deepStrictEqual(extractedKymo, [
    kymoShareUrl('AbC123_xyz'),
    kymoShareUrl('Second_999')
  ]);

  const existingKymo = [{
    id: 'imported-kymo-1',
    name: 'Late Night',
    source: 'Kymo',
    sourceUrl: 'https://kymo-share.kymo-music.workers.dev/p/AbC123_xyz',
    songs: [{ id: 'yt:1', title: 'Track 1' }]
  }];
  assert.strictEqual(
    findPlaylistBySourceUrl(existingKymo, 'kymo://playlist/AbC123_xyz')?.id,
    'imported-kymo-1',
    'matches existing Kymo playlist across URL forms'
  );
  assert.strictEqual(
    findPlaylistBySourceUrl(existingKymo, 'https://kymo-share.kymo-music.workers.dev/api/playlists/AbC123_xyz')?.id,
    'imported-kymo-1'
  );

  const shareSource = {
    name: '  Rainy Drive  ',
    description: '  Lo-fi beats  ',
    owner: 'Sidd',
    cover: 'https://img/cover.jpg',
    songs: [
      {
        id: 'yt:abc',
        title: 'Midnight Rain',
        artist: 'LoFi Lab',
        album: 'Night',
        duration: 184.4,
        cover: 'https://img/song.jpg',
        sourcePageUrl: 'https://www.youtube.com/watch?v=abc',
        spotifyUri: 'spotify:track:123',
        audioUrl: 'https://rr1.googlevideo.com/videoplayback?expire=9999999999&itag=140',
        offline: true,
        fullLength: true,
        resolvedProvider: 'yt-dlp',
        lyrics: [{ time: 1, text: 'line' }]
      },
      { id: 'empty-title', title: '   ', artist: 'Nobody' }
    ]
  };
  const payload = buildSharePayload(shareSource);
  assert.strictEqual(payload.name, 'Rainy Drive');
  assert.strictEqual(payload.description, 'Lo-fi beats');
  assert.strictEqual(payload.owner, 'Sidd');
  assert.strictEqual(payload.cover, 'https://img/cover.jpg');
  assert.strictEqual(payload.tracks.length, 1, 'drops tracks with empty titles');
  assert.deepStrictEqual(payload.tracks[0], {
    id: 'yt:abc',
    title: 'Midnight Rain',
    artist: 'LoFi Lab',
    album: 'Night',
    duration: 184,
    cover: 'https://img/song.jpg',
    sourcePageUrl: 'https://www.youtube.com/watch?v=abc',
    spotifyUri: 'spotify:track:123'
  });
  assert.strictEqual(shareSource.songs[0].offline, true, 'buildSharePayload must not mutate source track');

  const fp1 = playlistShareFingerprint(shareSource);
  const fpSameWithEphemeralChange = playlistShareFingerprint({
    ...shareSource,
    shareUrl: kymoShareUrl('AbC123_xyz'),
    songs: shareSource.songs.map((s) => ({ ...s, audioUrl: 'https://other.googlevideo.com/videoplayback?expire=1' }))
  });
  const fpRenamed = playlistShareFingerprint({ ...shareSource, name: 'Sunny Drive' });
  const fpTrackChanged = playlistShareFingerprint({
    ...shareSource,
    songs: [...shareSource.songs, { id: 'yt:def', title: 'Added Song', artist: 'Someone' }]
  });
  assert.strictEqual(fp1, fpSameWithEphemeralChange, 'fingerprint ignores ephemeral/share fields');
  assert.notStrictEqual(fp1, fpRenamed, 'fingerprint changes when playlist metadata changes');
  assert.notStrictEqual(fp1, fpTrackChanged, 'fingerprint changes when track list changes');

  assert.strictEqual(
    describeImportFailure({ reason: 'kymo-playlist-not-found' }),
    IMPORT_FAILURE_MESSAGES['kymo-playlist-not-found']
  );
  assert.strictEqual(
    describeImportFailure({ reason: 'invalid-kymo-link' }),
    IMPORT_FAILURE_MESSAGES['invalid-kymo-link']
  );
}

console.log('Import checks passed.');
