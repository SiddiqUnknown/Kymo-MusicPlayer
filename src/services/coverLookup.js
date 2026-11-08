// Cover art for tracks that arrived without one.
//
// The Spotify embed payload only exposes artwork for some tracks, and the Web
// API image it does expose is a 64px thumbnail. iTunes needs no key and returns
// 600px art for the same artist/title, which is one request per track instead
// of a new Spotify credential.
//
// ponytail: fixed-size request pool, no retry and no caching beyond the track
// itself. Add a retry/backoff if iTunes starts rate-limiting a big import.

const ITUNES_URL = 'https://itunes.apple.com/search';
const REQUEST_TIMEOUT_MS = 8000;
const CONCURRENCY = 6;

// A YouTube video id is 11 characters of base64url, and every id the app mints
// from a YouTube source is one of them: the search hits, the yt-dlp imports
// and the Invidious results all use the video id as the track id. The other id
// shapes (spotify:track:..., itunes:..., artist|title) are not video ids, and
// must not be turned into a thumbnail URL that 404s.
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;

/**
 * The artwork of a YouTube video, or null when the id is not a video id.
 *
 * The same URL the search and trending services hand out, so a track that is
 * rebuilt from its id alone shows the picture of the video it came from rather
 * than the picture of some other release of the same song.
 */
export function youtubeThumbnail(id) {
  const videoId = String(id || '').trim().replace(/^yt:/, '');
  return YOUTUBE_ID.test(videoId) ? `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg` : null;
}

/**
 * The watch page of a YouTube video, or null when the id is not a video id.
 *
 * The resolver needs this to play the video itself instead of searching for
 * the title again and possibly landing on a different upload.
 */
export function youtubeWatchUrl(id) {
  const videoId = String(id || '').trim().replace(/^yt:/, '');
  return YOUTUBE_ID.test(videoId) ? `https://www.youtube.com/watch?v=${videoId}` : null;
}

/**
 * The artwork of a track, whichever name the source gave it.
 *
 * One owner, because the card, the lyrics view and the ambient backdrop all
 * draw the same picture: three copies of this list are three chances for one
 * view to show something the others do not.
 */
export function coverOf(track) {
  return track?.cover
    || track?.thumbnail
    || track?.artwork
    || track?.albumCover
    || track?.albumArt
    || track?.image
    || track?.album?.images?.[0]?.url
    || null;
}

// iTunes hands out one artwork URL per track and lets the size be part of it.
// 300px is the largest this app ever draws: the playlist card cover is 150px
// tall and the player bar 56px, so 300px still covers both on a 2x display. The
// 600px variant this used to request is four times the pixels for a cover that
// is blurred to 100px behind the player anyway.
const hdArtwork = (url) => String(url || '').replace('100x100bb', '300x300bb');

/**
 * Shrinks a stored cover URL to the size this app actually draws.
 *
 * Covers fetched before this changed are persisted in playlists.json pointing at
 * artwork far larger than anything renders: Apple serves 720x720 by default and
 * YouTube's hq720 is 1280x720. 300px still covers the largest place a cover is
 * drawn - a 150px playlist card - on a 2x display.
 *
 * The library has to be walked once to bring them down; without that, every
 * existing row keeps paying the old cost forever. Returns the input unchanged
 * when there is nothing to shrink, so the caller only persists a real change.
 * Hosts this does not recognise (Spotify's CDN among them) are left alone rather
 * than rewritten into a URL that may not exist.
 */
export function downsizeCoverUrl(cover) {
  const url = String(cover || '').trim();
  if (!url) return cover;

  // Apple puts the size in the URL as an NxNbb token, as a path segment
  // (/720x720bb/...) or as a suffix (300x300bb.jpg). Matching the token alone
  // covers every variant they have shipped.
  if (url.includes('mzstatic.com')) {
    const resized = url.replace(/\d+x\d+bb/, '300x300bb');
    return resized === url ? cover : resized;
  }

  // YouTube: .../vi/<id>/<variant>.jpg, with an optional sqp query that has to
  // survive the swap. mqdefault keeps the same letterboxing as the variants it
  // replaces, so nothing changes on screen.
  if (url.includes('i.ytimg.com')) {
    const resized = url.replace(
      /\/(?:maxresdefault|sddefault|hq720|hqdefault|hq|mq|default)\.jpg/,
      '/mqdefault.jpg'
    );
    return resized === url ? cover : resized;
  }

  return cover;
}

/**
 * Artwork for one track, or undefined when iTunes has nothing. Never throws.
 */
export async function lookupArtwork(artist, title) {
  const term = `${artist || ''} ${title || ''}`.trim();
  if (!term) return undefined;

  try {
    const response = await fetch(`${ITUNES_URL}?term=${encodeURIComponent(term)}&entity=song&limit=1`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    if (!response.ok) return undefined;

    const payload = await response.json();
    const first = Array.isArray(payload?.results) ? payload.results[0] : null;
    return hdArtwork(first?.artworkUrl100) || undefined;
  } catch {
    // A missing cover is cosmetic; never let it fail an import.
    return undefined;
  }
}

/**
 * Strips a track cover that is really the playlist's own image.
 *
 * Playlists imported before per-track artwork existed had the playlist cover
 * copied onto every row, so all the art looks identical. The value is removed
 * rather than replaced: the track then counts as missing art and the iTunes
 * lookup fills it with the real album image.
 */
export function dropPlaylistCoverArt(playlist) {
  const playlistCover = typeof playlist?.cover === 'string' ? playlist.cover.trim() : '';
  const songs = Array.isArray(playlist?.songs) ? playlist.songs : [];
  if (!playlistCover) return { playlist, stripped: 0 };

  let stripped = 0;
  const next = songs.map(song => {
    if (song?.cover !== playlistCover) return song;
    stripped += 1;
    const { cover, ...rest } = song;
    return rest;
  });

  return { playlist: stripped > 0 ? { ...playlist, songs: next } : playlist, stripped };
}

/**
 * Fills in a cover for every track that has none, leaving the rest untouched.
 * Resolves to the same array shape it was given, with `covered` counts of what
 * changed, so the caller only has to persist when something was added.
 */
export async function backfillCovers(tracks) {
  const list = Array.isArray(tracks) ? tracks : [];
  const missingIndexes = list
    .map((track, index) => (track?.cover ? -1 : index))
    .filter(index => index !== -1);

  if (missingIndexes.length === 0) return { tracks: list, filled: 0 };

  const covers = new Array(missingIndexes.length);
  let cursor = 0;

  // Small worker pool: one request per track, but never a hundred at once.
  const workers = Array.from({ length: Math.min(CONCURRENCY, missingIndexes.length) }, async () => {
    while (cursor < missingIndexes.length) {
      const slot = cursor++;
      const index = missingIndexes[slot];
      const track = list[index];
      covers[slot] = await lookupArtwork(track?.artist, track?.title);
    }
  });
  await Promise.all(workers);

  const next = [...list];
  let filled = 0;
  missingIndexes.forEach((index, slot) => {
    if (!covers[slot]) return;
    next[index] = { ...next[index], cover: covers[slot] };
    filled += 1;
  });

  return { tracks: next, filled };
}