// Is this row the one that is playing?
//
// The id is the authority. Title+artist is only consulted when at least one
// side has no usable id, because comparing those loosely highlights the wrong
// row: play a Spotify-imported "One More Time" and a YouTube search result of
// the same song would light up together despite being different sources.

const trackId = (track) => (typeof track?.id === 'string' && track.id.trim() ? track.id.trim() : null);

// Accepts a bare `url` too so any producer that sets one still matches.
const trackUrl = (track) => {
  const value = track?.sourcePageUrl || track?.url;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
};

export function isSameTrack(track, currentTrack) {
  if (!track || !currentTrack) return false;

  const leftId = trackId(track);
  const rightId = trackId(currentTrack);
  // Both sides are identified, so the id settles it - no heuristics.
  if (leftId && rightId) return leftId === rightId;

  const leftUrl = trackUrl(track);
  const rightUrl = trackUrl(currentTrack);
  if (leftUrl && rightUrl) return leftUrl === rightUrl;

  const leftTitle = typeof track?.title === 'string' ? track.title.trim() : '';
  const rightTitle = typeof currentTrack?.title === 'string' ? currentTrack.title.trim() : '';
  if (!leftTitle || !rightTitle) return false;
  if (leftTitle !== rightTitle) return false;

  const leftArtist = String(track?.artist || '').trim();
  const rightArtist = String(currentTrack?.artist || '').trim();
  return leftArtist === rightArtist;
}