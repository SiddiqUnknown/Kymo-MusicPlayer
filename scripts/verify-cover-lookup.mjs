// Checks the artwork rules: a YouTube id gives the picture of that video, any
// other id gives nothing, and the artwork of a track is found under whichever
// name its source used.
//
// Run: node scripts/verify-cover-lookup.mjs

import assert from 'node:assert/strict';

import { coverOf, youtubeThumbnail, youtubeWatchUrl } from '../src/services/coverLookup.js';

// A YouTube video id is 11 characters of base64url, and it gives the picture
// of that exact video - the same URL the search service hands out.
{
  assert.equal(youtubeThumbnail('qQDaxjLReck'), 'https://i.ytimg.com/vi/qQDaxjLReck/mqdefault.jpg');
  assert.equal(youtubeWatchUrl('qQDaxjLReck'), 'https://www.youtube.com/watch?v=qQDaxjLReck');
}

// The other id shapes are not video ids, and must not be turned into a URL
// that 404s.
{
  for (const id of ['spotify:track:2SmKwCCSiUTjtR8I8rv6MS', 'itunes:1440857781', 'hindia|membasuh', '', null, undefined, 'short', 'waytoolongvideoid']) {
    assert.equal(youtubeThumbnail(id), null, `${id} is not a YouTube video id`);
    assert.equal(youtubeWatchUrl(id), null, `${id} is not a YouTube video id`);
  }
}

// The artwork is found under any of the names a source gives it, and a track
// without one says so rather than returning something empty.
{
  assert.equal(coverOf({ cover: 'a' }), 'a');
  assert.equal(coverOf({ thumbnail: 'b' }), 'b');
  assert.equal(coverOf({ artwork: 'c' }), 'c');
  assert.equal(coverOf({ albumCover: 'd' }), 'd');
  assert.equal(coverOf({ albumArt: 'e' }), 'e');
  assert.equal(coverOf({ image: 'f' }), 'f');
  assert.equal(coverOf({ album: { images: [{ url: 'g' }] } }), 'g');
  assert.equal(coverOf({}), null);
  assert.equal(coverOf(null), null);
}

console.log('Cover lookup checks passed.');
