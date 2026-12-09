import { fetchKymoPlaylist, isKymoShareCandidate } from './kymoShare.js';

// Thin renderer-side wrapper over the preload bridge (electron/preload.js).
// Every function resolves to a plain result object and never rejects, so a view
// always has something to render even when the main process is unreachable.
export const resolveFullAudio = async (track) => {
  const request = window.siddtifyApi?.stream?.resolveFullAudio;
  if (typeof request !== 'function') {
    return { success: false, reason: 'bridge-unavailable' };
  }

  try {
    const result = await request({
      title: track?.title,
      artist: track?.artist,
      duration: track?.duration,
      // Search results and yt-dlp imports already name their video; passing it
      // through avoids re-searching the title and picking a different upload.
      sourcePageUrl: track?.sourcePageUrl,
      // A retry asks for a different URL on purpose, so the cached result for
      // this track must not satisfy it.
      force: track?.force === true,
      background: track?.background === true
    });

    if (!result?.success) {
      return { success: false, reason: result?.reason || 'no-provider-match' };
    }

    return {
      success: true,
      data: {
        audioUrl: result.data.audioUrl,
        provider: result.data.provider,
        matchedTitle: result.data.matchedTitle,
        resolvedDuration: Number(result.data.resolvedDuration) || null,
        metadataDuration: Number(result.data.metadataDuration) || null,
        sourcePageUrl: result.data.sourcePageUrl || null
      }
    };
  } catch (error) {
    return { success: false, reason: 'bridge-threw', message: error?.message };
  }
};

export const LYRICS_FAILURE_MESSAGES = {
  'missing-title': 'This track has no title to look up.',
  'not-found': 'No synchronized lyrics available for this track',
  instrumental: 'This track is instrumental.',
  'rate-limited': 'LRCLIB is rate limiting us. Try again in a minute.',
  'request-failed': 'Could not reach LRCLIB. Check your connection.',
  'bridge-unavailable': 'Lyrics lookup needs the Kymo desktop app.',
  'fetch-threw': 'The lyrics lookup failed unexpectedly.'
};

/**
 * Fetches synced lyrics for a track. Resolves to
 * { status: 'synced' | 'plain' | 'instrumental' | 'not-found' | 'error' } and
 * never throws, so the view always has something to render.
 */
export const fetchTrackLyrics = async (track) => {
  if (!track?.title) return { status: 'not-found', reason: 'missing-title' };

  const request = window.siddtifyApi?.lyrics?.fetch;
  if (typeof request !== 'function') {
    return { status: 'error', reason: 'bridge-unavailable' };
  }

  try {
    const result = await request({
      title: track.title,
      artist: track.artist,
      duration: track.duration,
      // The length the resolver settled on is the length really playing - the
      // one the lyrics master has to be matched against - and matchedTitle is
      // the title of the upload being played, which carries its version tag
      // ("(Slowed)") even when the playlist title does not.
      resolvedDuration: track.resolvedDuration,
      matchedTitle: track.matchedTitle
    });
    if (!result || typeof result.status !== 'string') {
      return { status: 'error', reason: 'bridge-bad-payload' };
    }
    return result;
  } catch (error) {
    return { status: 'error', reason: 'fetch-threw', message: error?.message || null };
  }
};

export const getToolStatus = async () => {
  const request = window.siddtifyApi?.tools?.status;
  if (typeof request !== 'function') {
    return { success: false, reason: 'bridge-unavailable' };
  }
  try {
    return await request();
  } catch (error) {
    return { success: false, reason: 'bridge-threw', message: error?.message };
  }
};

function openUrlInBrowser(raw) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, reason: 'unsupported-protocol' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'unsupported-protocol' };
  }
  if (typeof window !== 'undefined' && typeof window.SiddtifyAndroidMedia?.openUrl === 'function') {
    try {
      if (window.SiddtifyAndroidMedia.openUrl(raw)) {
        return { ok: true };
      }
    } catch {
      // Fall through to window.open if native intent launch fails.
    }
  }
  if (typeof window === 'undefined' || typeof window.open !== 'function') {
    return { ok: false, reason: 'bridge-unavailable' };
  }
  window.open(raw, '_blank', 'noopener,noreferrer');
  return { ok: true };
}

/**
 * Hands a web URL to the operating system's browser. The main process enforces
 * an http/https allowlist, so this never trusts the caller to filter schemes.
 */
export const openExternalUrl = async (url) => {
  const raw = typeof url === 'string' ? url.trim() : '';
  if (!raw) return { ok: false, reason: 'empty-url' };

  const request = window.siddtifyApi?.shell?.openExternal;
  if (typeof request !== 'function') {
    return openUrlInBrowser(raw);
  }

  try {
    const res = await request(raw);
    if (res?.ok === false && res?.reason === 'mobile-browser-fallback') {
      return openUrlInBrowser(raw);
    }
    return res;
  } catch (error) {
    return { ok: false, reason: 'open-threw', message: error?.message };
  }
};

export const SEARCH_FAILURE_MESSAGES = {
  'empty-query': 'Type something to search for.',
  'no-results': 'No results for that search.',
  'search-unavailable': 'Could not reach the search servers. Check your internet connection and try again.',
  timeout: 'The search took too long. Try again.',
  'bridge-unavailable': 'Search needs the Kymo desktop app; it will not run in a plain browser.',
  'search-threw': 'Search hit an unexpected problem. Try again.'
};

// sourcePageUrl is deliberately optional. Only YouTube-backed sources have one,
// and dropping every result that lacks it means the iTunes fallback (the only
// source left when Invidious search is unreachable) renders nothing at all. A
// track without a video is still playable: the resolver searches YouTube by
// title and artist at play time.
const isPlayableSong = (song) => Boolean(song)
  && typeof song.title === 'string'
  && typeof song.artist === 'string'
  && (typeof song.sourcePageUrl === 'string' || song.requiresFullAudio === true || Boolean(song.audioUrl));

/**
 * Live song search. Returns { success: true, results } or
 * { success: false, reason, message } - never throws, so the caller always has
 * something to render.
 */
export const searchSongs = async (query) => {
  const trimmed = String(query || '').trim();
  if (!trimmed) return { success: false, reason: 'empty-query' };

  const request = window.siddtifyApi?.search?.songs;
  if (typeof request !== 'function') {
    return { success: false, reason: 'bridge-unavailable' };
  }

  try {
    const result = await request(trimmed);
    if (result?.success !== true) {
      // `message` names each endpoint that was tried and why it failed. It is
      // passed through rather than dropped: a generic message with no detail is
      // what makes a search failure impossible to diagnose.
      return { success: false, reason: result?.reason || 'search-failed', message: result?.message || null };
    }
    const results = (result.data?.results || []).filter(isPlayableSong);
    if (results.length === 0) return { success: false, reason: 'no-results' };
    return { success: true, query: result.data?.query || trimmed, results };
  } catch (error) {
    return { success: false, reason: 'search-threw', message: error?.message || null };
  }
};

export const TRENDING_FAILURE_MESSAGES = {
  'trending-unavailable': 'Could not reach any trending source. Check your connection.',
  'trending-threw': 'The trending lookup failed unexpectedly.',
  'bridge-unavailable': 'Trending needs the Kymo desktop app; it will not run in a plain browser.'
};

/**
 * Trending music for the home view. Returns { success: true, results } or
 * { success: false, reason, message } - never throws.
 */
export const fetchTrendingMusic = async () => {
  const request = window.siddtifyApi?.trending?.music;
  if (typeof request !== 'function') {
    return { success: false, reason: 'bridge-unavailable' };
  }

  try {
    const result = await request();
    if (result?.success !== true) {
      return { success: false, reason: result?.reason || 'trending-unavailable', message: result?.message || null };
    }
    const results = (result.data?.results || []).filter(isPlayableSong);
    if (results.length === 0) return { success: false, reason: 'trending-unavailable' };
    return { success: true, results };
  } catch (error) {
    return { success: false, reason: 'trending-threw', message: error?.message || null };
  }
};

export const TRACK_IMPORT_FAILURE_MESSAGES = {
  'empty-url': 'Paste a Spotify track link first.',
  'not-a-track-url': 'That is not a Spotify track link.',
  'no-metadata': 'Spotify did not return a title for that link.',
  'search-failed': 'Could not find that song on YouTube.',
  'bridge-unavailable': 'Track import needs the Kymo desktop app.',
  'bridge-threw': 'The import hit an unexpected problem.'
};

export const IMPORT_FAILURE_MESSAGES = {
  'not-a-spotify-playlist': 'That link is not a Spotify playlist. Paste a spotify.com/playlist/... link.',
  'playlist-unavailable': 'Spotify cannot serve that playlist. It may be private, deleted, region-locked, or the link may be wrong.',
  'bridge-unavailable': 'The Kymo Spotify bridge is unavailable. Run Kymo in the desktop app, not a plain browser.',
  'no-tracks': 'Spotify returned no playable tracks for that playlist.',
  'no-supported-playlist-source': 'Could not import that link. yt-dlp may not support that source, or the URL may be wrong.',
  'yt-dlp-not-installed': 'Non-Spotify imports need yt-dlp. Install it, then restart Kymo.',
  'yt-dlp-unsupported-url': 'yt-dlp does not support that URL.',
  'yt-dlp-empty-playlist': 'Nothing came back for that link. If it is one video, link the video\'s own address.',
  'yt-dlp-invalid-json': 'yt-dlp returned invalid data for that link.',
  'yt-dlp-not-a-video': 'That link is a list of videos, not one video.',
  'live-in-progress': 'That stream is still live. Import it once the broadcast has ended.',
  'spotify-token-missing': 'Spotify Web API token not configured. See README for SPOTIFY_ACCESS_TOKEN.',
  'spotify-token-invalid': 'Your Spotify token is invalid or expired.',
  'spotify-playlist-private-or-unavailable': 'Spotify cannot access that playlist. If it is private, connect your Spotify account first.',
  'spotify-api-error': 'Spotify Web API request failed.',
  'invalid-kymo-link': 'That Kymo playlist link is invalid. Check the link and try again.',
  'kymo-playlist-not-found': 'That shared Kymo playlist could not be found. It may have expired or been deleted.',
  'unsupported-source': 'Paste a playlist link from Kymo, Spotify, YouTube, SoundCloud, or Bandcamp.',
  timeout: 'The server took too long to respond. Try again.',
  'network-error': 'Could not reach the server. Check your connection.'
};

/**
 * What the import modal says when an import fails.
 *
 * The reason alone is a code, and the message that came with it is what yt-dlp
 * actually said - a private stream, a sign it could not solve, a link that is
 * not a playlist. Both are shown, so the next failure can be read off the
 * screen instead of out of the log.
 */
export const describeImportFailure = (result) => {
  const reason = String(result?.reason || 'unknown');
  const known = IMPORT_FAILURE_MESSAGES[reason];
  const detail = String(result?.message || '').trim().split('\n').filter(Boolean).slice(-1)[0];
  // yt-dlp's own words are long; the first part is the one that says why.
  const short = !detail ? '' : (detail.length > 160 ? `${detail.slice(0, 160)}...` : detail);

  if (!known) return `Import failed (${reason}).${short ? ` ${short}` : ''}`;
  if (!short) return known;
  return `${known} (${short})`;
};

/**
 * Reads one Spotify track link through the public oEmbed endpoint (no key, no
 * OAuth) and returns the metadata a song record needs.
 */
export const fetchSpotifyTrack = async (url) => {
  if (!String(url || '').trim()) return { success: false, reason: 'empty-url' };

  const request = window.siddtifyApi?.spotify?.fetchTrack;
  if (typeof request !== 'function') return { success: false, reason: 'bridge-unavailable' };

  try {
    const result = await request(String(url).trim());
    if (!result?.success) return { success: false, reason: result?.reason || 'no-metadata' };
    return { success: true, track: result.data };
  } catch (error) {
    return { success: false, reason: 'bridge-threw', message: error?.message };
  }
};

// Must match AUDIO_SCHEME in electron/offlineStore.js, which serves it from
// disk. Kept as a string here rather than imported because the renderer is a
// webpack bundle and the main-process module reaches for `electron` on load.
const OFFLINE_AUDIO_SCHEME = 'siddtify-offline';

/** The URL <audio> uses for a downloaded track. */
export const offlineAudioUrl = (trackId) => {
  if (!trackId) return null;
  const isTauri = Boolean(typeof window !== 'undefined' && (window.__TAURI_INTERNALS__ || window.__TAURI__));
  if (isTauri) {
    return `http://${OFFLINE_AUDIO_SCHEME}.localhost/track/${encodeURIComponent(String(trackId))}`;
  }
  return `${OFFLINE_AUDIO_SCHEME}://track/${encodeURIComponent(String(trackId))}`;
};

export const OFFLINE_FAILURE_MESSAGES = {
  'yt-dlp-not-installed': 'Downloads need yt-dlp. Install it, then restart Kymo.',
  'missing-identity': 'That song has no id, so it cannot be stored offline.',
  'missing-title': 'That song has no title to look up.',
  'no-video-found': 'YouTube has no video for that song.',
  'preview-length': 'Every YouTube match for that song is a short clip, not the full track.',
  'download-threw': 'That song hit an unexpected problem and was skipped.',
  'no-file-produced': 'yt-dlp could not get the audio for that song.',
  'unsupported-url': 'yt-dlp cannot download from that source.',
  'offline-load-threw': 'The offline library could not be read.',
  'offline-download-threw': 'The download hit an unexpected problem.',
  'bridge-stale': 'Restart Kymo to finish updating, then try again.',
  'bridge-unavailable': 'Offline downloads need the Kymo desktop app.',
  'not-found': 'That track is not in the offline library.',
  'delete-failed': 'Could not delete that track.',
  'delete-threw': 'The delete operation failed unexpectedly.'
};

// Electron rejects an invoke whose channel the running main process never
// registered. That is not a download failure: it means preload.js is newer than
// main.js, which happens whenever only the renderer is reloaded. Named
// separately because the fix is "restart the app", and the generic message
// sends people looking for a network problem that is not there.
const STALE_BRIDGE_PATTERN = /No handler registered/i;

function describeBridgeError(error) {
  const message = error?.message || '';
  if (STALE_BRIDGE_PATTERN.test(message)) return { reason: 'bridge-stale', message };
  return { reason: 'bridge-threw', message };
}

const EMPTY_DOWNLOAD = { ok: false, downloaded: [], alreadyHave: [], failed: [] };

/** The tracks already on disk, with entries whose file has gone dropped. */
export const loadOfflineLibrary = async () => {
  const request = window.siddtifyApi?.offline?.load;
  if (typeof request !== 'function') return { success: false, reason: 'bridge-unavailable', tracks: [] };

  try {
    const result = await request();
    if (!result?.success) return { success: false, reason: result?.reason || 'offline-load-threw', tracks: [] };
    const tracks = Array.isArray(result.tracks) ? result.tracks : [];
    return {
      success: true,
      tracks: tracks.map(t => ({
        ...t,
        audioUrl: t.audioUrl || offlineAudioUrl(t.id),
        fullLength: true,
        offline: true
      }))
    };
  } catch (error) {
    const described = describeBridgeError(error);
    return {
      success: false,
      reason: described.reason === 'bridge-stale' ? described.reason : 'offline-load-threw',
      message: described.message,
      tracks: []
    };
  }
};

/**
 * Downloads tracks one after another.
 *
 * Progress does not come back through here: the main process pushes it per track
 * on `offline:onProgress`, so a playlist of songs can report movement while this
 * call is still pending.
 */
export const downloadOfflineTracks = async (tracks) => {
  const request = window.siddtifyApi?.offline?.download;
  if (typeof request !== 'function') return { ...EMPTY_DOWNLOAD, reason: 'bridge-unavailable' };

  try {
    const result = await request(tracks);
    return result || { ...EMPTY_DOWNLOAD, reason: 'offline-download-threw' };
  } catch (error) {
    const described = describeBridgeError(error);
    return {
      ...EMPTY_DOWNLOAD,
      reason: described.reason === 'bridge-stale' ? described.reason : 'offline-download-threw',
      message: described.message
    };
  }
};

export const deleteOfflineTracks = async (ids) => {
  const request = window.siddtifyApi?.offline?.delete;
  if (typeof request !== 'function') return { ok: false, removed: [], failed: [], reason: 'bridge-unavailable' };

  try {
    const result = await request(ids);
    return result || { ok: false, removed: [], failed: [], reason: 'delete-threw' };
  } catch (error) {
    const described = describeBridgeError(error);
    return {
      ok: false,
      removed: [],
      failed: [],
      reason: described.reason === 'bridge-stale' ? described.reason : 'delete-threw',
      message: described.message
    };
  }
};

export const RECOMMENDATION_FAILURE_MESSAGES = {
  'no-seeds': 'Play or search for something first and recommendations will appear here.',
  'no-recommendations': 'Nothing new came up for the artists in your history.',
  'recommendation-unavailable': 'Could not reach the search servers to build recommendations.',
  'recommendation-threw': 'The recommendation lookup failed unexpectedly.',
  'bridge-unavailable': 'Recommendations need the Kymo desktop app.'
};

/**
 * "For You" for the home view.
 *
 * `exclude` carries what has already been heard so the feed never leads with
 * the song that is playing right now. Returns { success, results, seeds } or
 * { success: false, reason } - never throws, so the view can fall back to
 * trending instead of showing an error.
 */
export const fetchRecommendations = async (seeds, exclude = {}) => {
  const request = window.siddtifyApi?.recommend?.music;
  if (typeof request !== 'function') return { success: false, reason: 'bridge-unavailable' };

  try {
    const result = await request({
      seeds,
      excludeIds: Array.isArray(exclude.ids) ? exclude.ids : [],
      excludeKeys: Array.isArray(exclude.keys) ? exclude.keys : []
    });

    if (result?.success !== true) {
      return { success: false, reason: result?.reason || 'recommendation-unavailable', message: result?.message || null };
    }

    const results = (result.data?.results || []).filter(isPlayableSong);
    if (results.length === 0) return { success: false, reason: 'no-recommendations' };
    return { success: true, results, seeds: result.data?.seeds || [] };
  } catch (error) {
    return { success: false, reason: 'recommendation-threw', message: error?.message };
  }
};

export const getSpotifyAuthStatus = async () => {
  const request = window.siddtifyApi?.spotify?.authStatus;
  if (typeof request !== 'function') return { connected: false, supported: false };
  try {
    const res = await request();
    return { connected: Boolean(res?.connected), supported: res?.supported !== false };
  } catch {
    return { connected: false, supported: false };
  }
};

export const connectSpotifyAccount = async () => {
  const request = window.siddtifyApi?.spotify?.connect;
  if (typeof request !== 'function') return { success: false, connected: false, reason: 'bridge-unavailable' };
  try {
    return await request();
  } catch (error) {
    return { success: false, connected: false, reason: 'connect-threw', message: error?.message };
  }
};

export const disconnectSpotifyAccount = async () => {
  const request = window.siddtifyApi?.spotify?.disconnect;
  if (typeof request !== 'function') return { success: false, connected: false, reason: 'bridge-unavailable' };
  try {
    return await request();
  } catch (error) {
    return { success: false, connected: false, reason: 'disconnect-threw', message: error?.message };
  }
};

export const parsePlaylist = async (url) => {
  if (!url?.trim()) {
    return { success: false, reason: 'empty-url' };
  }

  const trimmed = url.trim();
  if (isKymoShareCandidate(trimmed)) {
    return fetchKymoPlaylist(trimmed);
  }

  const fetchPlaylist = window.siddtifyApi?.spotify?.fetchPlaylist;
  if (typeof fetchPlaylist !== 'function') {
    return { success: false, reason: 'bridge-unavailable' };
  }

  try {
    const result = await fetchPlaylist(trimmed);
    if (!result?.success) {
      return { success: false, reason: result?.reason || 'bridge-failed', message: result?.message, attempts: result?.attempts };
    }

    const tracks = Array.isArray(result.data?.tracks) ? result.data.tracks : [];
    if (tracks.length === 0) {
      return { success: false, reason: 'no-tracks', attempts: result?.attempts };
    }

    return {
      success: true,
      attempts: result?.attempts,
      data: {
        name: result.data.name || undefined,
        owner: result.data.owner || undefined,
        cover: result.data.cover || undefined,
        description: result.data.description || 'Imported from Spotify',
        via: result.data.via || 'spotify-embed',
        fetchedTrackCount: tracks.length,
        trackTotal: Number(result.data.trackTotal) || null,
        tracksTruncated: result.data.tracksTruncated === true,
        sourceTrackLimit: Number(result.data.sourceTrackLimit) || null,
        tracks: tracks.map((track, index) => ({
          id: track.id || `spotify-${Date.now()}-${index}`,
          title: track.title || `Track ${index + 1}`,
          artist: track.artist || 'Unknown Artist',
          album: track.album,
          duration: Number(track.duration) || 0,
          cover: track.cover,
          spotifyUri: track.spotifyUri,
          sourcePageUrl: track.sourcePageUrl,
          audioUrl: track.audioUrl,
          previewOnly: false,
          requiresFullAudio: true,
          lyrics: Array.isArray(track.lyrics) ? track.lyrics : []
        }))
      }
    };
  } catch (error) {
    return { success: false, reason: 'bridge-threw', message: error?.message };
  }
};

