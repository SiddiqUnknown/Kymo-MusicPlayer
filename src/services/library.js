import { extractSpotifyPlaylistId } from './playlistParser.mjs';
import { extractKymoPlaylistId } from './kymoShare.js';
import { sanitizeTrackForStorage } from './streamUrl.js';

// Library mutation rules, kept pure so they can be exercised without React.
//
// Liked Songs is an ordinary playlist in the model rather than separate state:
// it then shows up in the sidebar and library, and persists through the same
// path as every other playlist, instead of having a second copy to keep in sync.

export const LIKED_SONGS_ID = 'liked';
export const PLAYLIST_NAME_MAX = 60;
export const PLAYLIST_DESCRIPTION_MAX = 240;

/**
 * Builds a new, empty playlist.
 *
 * The id is derived from the clock but made unique against the existing library:
 * two playlists created in the same millisecond would otherwise share an id,
 * which breaks React keys and makes delete-by-id remove the wrong one.
 *
 * @returns {{playlist: object|null, error: string|null}}
 */
export function createPlaylist(name, playlists = [], { now = Date.now() } = {}) {
  const trimmed = String(name || '').replace(/\s+/g, ' ').trim();
  if (!trimmed) return { playlist: null, error: 'name-required' };
  if (trimmed.length > PLAYLIST_NAME_MAX) return { playlist: null, error: 'name-too-long' };

  const taken = new Set(playlists.map((playlist) => playlist?.id));
  const base = `playlist-${now.toString(36)}`;
  let id = base;
  let suffix = 1;
  while (taken.has(id)) id = `${base}-${++suffix}`;

  return {
    error: null,
    playlist: {
      id,
      name: trimmed,
      description: '',
      songs: [],
      createdAt: now
    }
  };
}

const LIKED_SONGS = {
  id: LIKED_SONGS_ID,
  name: 'Liked Songs',
  description: 'Your favorite tracks',
  songs: []
};

const containsSong = (playlist, song) => (playlist.songs || []).some((entry) => entry?.id === song.id);

/**
 * The image to show for a playlist: its own cover, or the artwork of its first
 * song. Manually created playlists have no cover of their own, so without this
 * they render as an empty box forever.
 */
export function playlistCover(playlist) {
  const own = typeof playlist?.cover === 'string' ? playlist.cover.trim() : '';
  if (own) return own;
  const first = playlist?.songs?.[0];
  return typeof first?.cover === 'string' && first.cover.trim() ? first.cover : null;
}

/**
 * Adds a song to a playlist, creating the playlist when it does not exist yet.
 * Returns the original array unchanged when the song is already there, so
 * callers can skip the persistence write for a no-op.
 *
 * @returns {{playlists: object[], added: boolean, playlist: object|null}}
 */
export function addSongToPlaylist(playlists, playlistId, song) {
  if (!song?.id) return { playlists, added: false, playlist: null };

  const cleanSong = sanitizeTrackForStorage(song);
  const existing = playlists.find((playlist) => playlist.id === playlistId);

  if (!existing) {
    const created = {
      ...(playlistId === LIKED_SONGS_ID ? LIKED_SONGS : {}),
      id: playlistId,
      songs: [cleanSong]
    };
    return { playlists: [...playlists, created], added: true, playlist: created };
  }

  if (containsSong(existing, cleanSong)) {
    return { playlists, added: false, playlist: existing };
  }

  const songs = [...(existing.songs || []), cleanSong];
  const updated = {
    ...existing,
    songs,
    // A playlist with no art of its own adopts the first song added to it.
    cover: playlistCover(existing) || cleanSong.cover
  };
  return {
    playlists: playlists.map((playlist) => (playlist.id === playlistId ? updated : playlist)),
    added: true,
    playlist: updated
  };
}

/**
 * Appends a batch of songs to an existing playlist immutably, sanitizing each
 * track and skipping duplicates (both against existing songs and within the
 * incoming batch). Adopts the first song's cover if the playlist has none yet.
 *
 * @returns {{playlists: object[], addedCount: number, skippedCount: number, playlist: object|null}}
 */
export function addSongsToPlaylist(playlists, playlistId, songs) {
  const incoming = Array.isArray(songs) ? songs : [];
  const existing = playlists.find((playlist) => playlist?.id === playlistId);
  if (!existing || incoming.length === 0) {
    return { playlists, addedCount: 0, skippedCount: 0, playlist: existing || null };
  }

  const existingSongs = Array.isArray(existing.songs) ? existing.songs : [];
  const seenIds = new Set(existingSongs.map((entry) => entry?.id).filter(Boolean));
  const toAdd = [];
  let skippedCount = 0;

  for (const song of incoming) {
    if (!song?.id || seenIds.has(song.id) || containsSong(existing, song)) {
      skippedCount += 1;
      continue;
    }
    seenIds.add(song.id);
    toAdd.push(sanitizeTrackForStorage(song));
  }

  if (toAdd.length === 0) {
    return { playlists, addedCount: 0, skippedCount, playlist: existing };
  }

  const firstAddedCover = toAdd.find((entry) => typeof entry?.cover === 'string' && entry.cover.trim())?.cover;
  const updated = {
    ...existing,
    songs: [...existingSongs, ...toAdd],
    cover: playlistCover(existing) || firstAddedCover || existing.cover
  };

  return {
    playlists: playlists.map((playlist) => (playlist?.id === playlistId ? updated : playlist)),
    addedCount: toAdd.length,
    skippedCount,
    playlist: updated
  };
}

/**
 * Whether a playlist already holds a song. This is what drives the heart state,
 * so it matches addSongToPlaylist's own notion of membership: same track id.
 */
export function isSongInPlaylist(playlists, playlistId, song) {
  if (!song?.id) return false;
  const playlist = playlists.find((entry) => entry?.id === playlistId);
  return containsSong(playlist || {}, song);
}

/**
 * Removes a song. Returns the original array when the playlist is unknown or the
 * song is not in it, so callers can skip the persistence write for a no-op.
 *
 * @returns {{playlists: object[], removed: boolean, playlist: object|null}}
 */
export function removeSongFromPlaylist(playlists, playlistId, song) {
  if (!song?.id) return { playlists, removed: false, playlist: null };

  const existing = playlists.find((playlist) => playlist?.id === playlistId);
  if (!existing || !containsSong(existing, song)) {
    return { playlists, removed: false, playlist: existing || null };
  }

  const songs = (existing.songs || []).filter((entry) => entry?.id !== song.id);
  return {
    playlists: playlists.map((playlist) => (playlist.id === playlistId ? { ...playlist, songs } : playlist)),
    removed: true,
    playlist: { ...existing, songs }
  };
}

/**
 * Updates a playlist's name and/or description. Fields left undefined keep
 * their current value, so a rename-only edit does not clear the description.
 *
 * @returns {{playlists: object[], updated: boolean, error: string|null}}
 */
export function updatePlaylist(playlists, playlistId, { name, description } = {}) {
  const existing = playlists.find((playlist) => playlist?.id === playlistId);
  if (!existing) return { playlists, updated: false, error: 'playlist-not-found' };

  const changes = {};

  if (name !== undefined) {
    const trimmed = String(name || '').replace(/\s+/g, ' ').trim();
    if (!trimmed) return { playlists, updated: false, error: 'name-required' };
    if (trimmed.length > PLAYLIST_NAME_MAX) return { playlists, updated: false, error: 'name-too-long' };
    if (trimmed !== existing.name) changes.name = trimmed;
  }

  if (description !== undefined) {
    const trimmed = String(description || '').replace(/\s+/g, ' ').trim();
    if (trimmed.length > PLAYLIST_DESCRIPTION_MAX) {
      return { playlists, updated: false, error: 'description-too-long' };
    }
    if (trimmed !== (existing.description || '')) changes.description = trimmed;
  }

  if (Object.keys(changes).length === 0) {
    return { playlists, updated: false, error: null };
  }

  return {
    playlists: playlists.map((playlist) => (playlist.id === playlistId ? { ...playlist, ...changes } : playlist)),
    updated: true,
    error: null
  };
}

/**
 * Finds an already-imported playlist by the URL it came from. Imported playlists
 * carry `sourceUrl`, so re-importing the same link is detectable instead of
 * silently appending a second copy. Matches Spotify playlist IDs across query
 * parameter differences (e.g. changing `?si=...` share tokens).
 */
export function findPlaylistBySourceUrl(playlists, sourceUrl) {
  const needle = String(sourceUrl || '').trim();
  if (!needle) return null;

  const exact = playlists.find((playlist) => playlist?.sourceUrl === needle);
  if (exact) return exact;

  const spotifyId = extractSpotifyPlaylistId(needle);
  if (spotifyId) {
    return playlists.find((playlist) => extractSpotifyPlaylistId(playlist?.sourceUrl) === spotifyId) || null;
  }

  const kymoId = extractKymoPlaylistId(needle);
  if (kymoId) {
    return playlists.find((playlist) => extractKymoPlaylistId(playlist?.sourceUrl) === kymoId) || null;
  }

  return null;
}

/**
 * Replaces an imported playlist's tracks and source metadata in place while
 * keeping its local id and creation timestamp intact.
 */
export function refreshImportedPlaylist(playlists, playlistId, importedData, sourceUrl) {
  let updatedPlaylist = null;
  const next = playlists.map((playlist) => {
    if (playlist?.id !== playlistId) return playlist;
    updatedPlaylist = {
      ...playlist,
      name: importedData.name || playlist.name,
      owner: importedData.owner ?? playlist.owner,
      cover: importedData.cover || playlist.cover,
      description: importedData.description || playlist.description,
      songs: importedData.songs,
      trackTotal: importedData.trackTotal ?? null,
      tracksTruncated: importedData.tracksTruncated === true,
      sourceTrackLimit: importedData.sourceTrackLimit ?? null,
      source: importedData.source || playlist.source,
      sourceUrl: importedData.sourceUrl || sourceUrl || playlist.sourceUrl,
      importedVia: importedData.via || playlist.importedVia
    };
    return updatedPlaylist;
  });

  return { playlists: next, playlist: updatedPlaylist };
}
