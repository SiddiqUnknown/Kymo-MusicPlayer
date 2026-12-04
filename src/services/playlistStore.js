import { sanitizeTrackForStorage } from './streamUrl.js';

// Renderer side of playlist persistence. The Electron main process owns the
// file; this module is the only place the renderer touches that channel, so the
// rest of the app just asks for playlists and never learns how they are stored.
const BRIDGE_MISSING = 'bridge-unavailable';

const sanitizePlaylists = (playlists) => (Array.isArray(playlists) ? playlists.map((playlist) => {
  if (!playlist || !Array.isArray(playlist.songs)) return playlist;
  let changed = false;
  const songs = playlist.songs.map((song) => {
    const clean = sanitizeTrackForStorage(song);
    if (clean !== song) changed = true;
    return clean;
  });
  return changed ? { ...playlist, songs } : playlist;
}) : []);

/**
 * Reads the saved playlists. Never rejects: an unavailable store is a state the
 * app can run in (sample library, no persistence), not an exception.
 */
export const loadPlaylists = async () => {
  const request = window.siddtifyApi?.playlists?.load;
  if (typeof request !== 'function') {
    return { status: 'unavailable', playlists: [], reason: BRIDGE_MISSING };
  }

  try {
    const result = await request();
    if (!result || !Array.isArray(result.playlists)) {
      return { status: 'unavailable', playlists: [], reason: 'bridge-bad-payload' };
    }
    return { ...result, playlists: sanitizePlaylists(result.playlists) };
  } catch (error) {
    return { status: 'unavailable', playlists: [], reason: 'bridge-threw', error: error?.message };
  }
};

export const savePlaylists = async (playlists) => {
  const request = window.siddtifyApi?.playlists?.save;
  if (typeof request !== 'function') {
    return { ok: false, reason: BRIDGE_MISSING };
  }

  try {
    const result = await request(sanitizePlaylists(playlists));
    if (result?.ok === true) return { ok: true, path: result.path };
    return { ok: false, reason: result?.reason || 'write-failed', error: result?.error, path: result?.path };
  } catch (error) {
    return { ok: false, reason: 'bridge-threw', error: error?.message };
  }
};

/** Turns a failed load into something worth showing the user. */
export const describeLoadFailure = (result) => {
  switch (result?.status) {
    case 'unavailable':
      return 'Playlist saving needs the SiddTify desktop app. Imports work in this session but will not survive a restart.';
    case 'corrupt':
      return `Saved playlists could not be read (${result.reason || 'unrecognised file'})${result.backup ? `; a copy was kept at ${result.backup}` : ''}. SiddTify started from the built-in library.`;
    case 'unreadable':
      return `Saved playlists could not be opened${result.path ? ` at ${result.path}` : ''} (${result.reason || 'read failed'}). SiddTify started from the built-in library.`;
    default:
      return null;
  }
};

export const describeSaveFailure = (result) => {
  switch (result?.reason) {
    case BRIDGE_MISSING:
      return 'Playlist saving needs the SiddTify desktop app. Changes in this session will be lost on restart.';
    case 'EACCES':
    case 'EPERM':
      return `SiddTify cannot write ${result.path || 'the playlist store'}; the folder may be read-only.`;
    case 'ENOSPC':
      return 'No space left on the drive to save your playlists.';
    default:
      return `Could not save playlists (${result?.reason || 'write failed'}${result?.error ? `: ${result.error}` : ''}). Changes work in this session but will be lost on restart.`;
  }
};