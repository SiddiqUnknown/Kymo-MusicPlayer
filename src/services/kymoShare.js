import { sanitizeTrackForStorage } from './streamUrl.js';

export const KYMO_SHARE_ORIGIN = 'https://kymo-share.kymo-music.workers.dev';

const KYMO_SHARE_HOST = 'kymo-share.kymo-music.workers.dev';
const KYMO_ID_PATTERN = /^[A-Za-z0-9_-]{6,32}$/;
const REQUEST_TIMEOUT_MS = 12000;

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return '';
  }
}

export function extractKymoPlaylistId(url) {
  const raw = typeof url === 'string' ? url.trim() : '';
  if (!raw) return null;

  const schemeMatch = raw.match(/^kymo:\/\/playlist\/([^/?#]+)\/?(?:[?#].*)?$/i);
  if (schemeMatch) {
    const id = safeDecode(schemeMatch[1]);
    return KYMO_ID_PATTERN.test(id) ? id : null;
  }

  const candidate = /^kymo-share\.kymo-music\.workers\.dev\//i.test(raw)
    ? `https://${raw}`
    : raw;

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.hostname.toLowerCase() !== KYMO_SHARE_HOST) return null;

  const pathMatch = parsed.pathname.match(/^\/(?:p|api\/playlists)\/([^/]+)\/?$/);
  if (!pathMatch) return null;

  const id = safeDecode(pathMatch[1]);
  return KYMO_ID_PATTERN.test(id) ? id : null;
}

export function isKymoShareCandidate(url) {
  const raw = typeof url === 'string' ? url.trim() : '';
  if (!raw) return false;
  if (/^kymo:\/\//i.test(raw)) return true;
  const candidate = /^kymo-share\.kymo-music\.workers\.dev(?:\/|$)/i.test(raw)
    ? `https://${raw}`
    : raw;
  try {
    const parsed = new URL(candidate);
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:')
      && parsed.hostname.toLowerCase() === KYMO_SHARE_HOST;
  } catch {
    return false;
  }
}

export function isKymoShareUrl(url) {
  return extractKymoPlaylistId(url) !== null;
}

export function kymoShareUrl(id) {
  return `${KYMO_SHARE_ORIGIN}/p/${id}`;
}

function cleanOptionalString(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

export function buildSharePayload(playlist) {
  const rawTracks = Array.isArray(playlist?.songs)
    ? playlist.songs
    : (Array.isArray(playlist?.tracks) ? playlist.tracks : []);

  const tracks = [];
  for (const raw of rawTracks) {
    const safe = sanitizeTrackForStorage(raw);
    const title = cleanOptionalString(safe?.title);
    if (!title) continue;

    const rawDuration = Number(safe.duration);
    const duration = Number.isFinite(rawDuration) && rawDuration > 0 ? Math.round(rawDuration) : 0;

    const track = {
      id: safe.id !== undefined && safe.id !== null && String(safe.id).trim() ? String(safe.id).trim() : undefined,
      title,
      artist: cleanOptionalString(safe.artist) || 'Unknown Artist',
      album: cleanOptionalString(safe.album),
      duration,
      cover: cleanOptionalString(safe.cover),
      sourcePageUrl: cleanOptionalString(safe.sourcePageUrl),
      spotifyUri: cleanOptionalString(safe.spotifyUri)
    };

    const compact = {};
    for (const [key, value] of Object.entries(track)) {
      if (value !== undefined) compact[key] = value;
    }
    tracks.push(compact);
  }

  const name = cleanOptionalString(playlist?.name) || 'Untitled Playlist';
  const description = typeof playlist?.description === 'string' ? playlist.description.trim() : '';
  const owner = cleanOptionalString(playlist?.owner);
  const cover = cleanOptionalString(playlist?.cover);

  return {
    name,
    description,
    ...(owner ? { owner } : {}),
    ...(cover ? { cover } : {}),
    tracks
  };
}

function fnv1aHex(text, seed = 0x811c9dc5) {
  let hash = seed >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export function playlistShareFingerprint(playlist) {
  const rawTracks = Array.isArray(playlist?.songs)
    ? playlist.songs
    : (Array.isArray(playlist?.tracks) ? playlist.tracks : []);

  const trackSummary = rawTracks.map((track) => [
    track?.id != null ? String(track.id).trim() : '',
    typeof track?.title === 'string' ? track.title.trim() : '',
    typeof track?.artist === 'string' ? track.artist.trim() : '',
    typeof track?.sourcePageUrl === 'string' ? track.sourcePageUrl.trim() : ''
  ]);

  const canonical = JSON.stringify([
    typeof playlist?.name === 'string' ? playlist.name.trim() : '',
    typeof playlist?.description === 'string' ? playlist.description.trim() : '',
    typeof playlist?.cover === 'string' ? playlist.cover.trim() : '',
    trackSummary
  ]);

  return `v1:${rawTracks.length}:${fnv1aHex(canonical, 0x811c9dc5)}${fnv1aHex(canonical, 0x9e3779b1)}`;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function shareKymoPlaylist(playlist) {
  const payload = buildSharePayload(playlist);
  if (payload.tracks.length === 0) {
    return { ok: false, reason: 'empty-playlist' };
  }

  try {
    const response = await fetchWithTimeout(`${KYMO_SHARE_ORIGIN}/api/playlists`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const body = await response.json().catch(() => null);
    if (!response.ok || !body?.ok || !body?.id) {
      return {
        ok: false,
        reason: typeof body?.error === 'string' ? body.error : `http-${response.status}`,
        message: typeof body?.message === 'string' ? body.message : undefined
      };
    }

    const id = String(body.id);
    const url = cleanOptionalString(body.url) || kymoShareUrl(id);
    const trackCount = Number(body.trackCount) || payload.tracks.length;
    return { ok: true, id, url, trackCount };
  } catch (error) {
    if (error?.name === 'AbortError') {
      return { ok: false, reason: 'timeout', message: 'Request timed out' };
    }
    return { ok: false, reason: 'network-error', message: error?.message || undefined };
  }
}

export async function fetchKymoPlaylist(url) {
  const id = extractKymoPlaylistId(url);
  if (!id) {
    return { success: false, reason: 'invalid-kymo-link' };
  }

  try {
    const response = await fetchWithTimeout(`${KYMO_SHARE_ORIGIN}/api/playlists/${encodeURIComponent(id)}`, {
      method: 'GET',
      headers: { Accept: 'application/json' }
    });

    if (response.status === 404) {
      return { success: false, reason: 'kymo-playlist-not-found' };
    }

    const body = await response.json().catch(() => null);
    if (!response.ok || !body?.ok || !body?.playlist) {
      if (response.status === 400 && body?.error === 'invalid-id') {
        return { success: false, reason: 'invalid-kymo-link' };
      }
      return {
        success: false,
        reason: typeof body?.error === 'string' ? body.error : `http-${response.status}`,
        message: typeof body?.message === 'string' ? body.message : undefined
      };
    }

    const pl = body.playlist;
    const rawTracks = Array.isArray(pl.tracks) ? pl.tracks : [];
    const tracks = rawTracks
      .filter((track) => track && typeof track === 'object' && cleanOptionalString(track.title))
      .map((track, index) => ({
        id: track.id !== undefined && track.id !== null && String(track.id).trim()
          ? String(track.id).trim()
          : `kymo-${id}-${index}`,
        title: track.title.trim(),
        artist: cleanOptionalString(track.artist) || 'Unknown Artist',
        album: cleanOptionalString(track.album),
        duration: Number.isFinite(Number(track.duration)) && Number(track.duration) > 0
          ? Math.round(Number(track.duration))
          : 0,
        cover: cleanOptionalString(track.cover),
        sourcePageUrl: cleanOptionalString(track.sourcePageUrl),
        spotifyUri: cleanOptionalString(track.spotifyUri),
        audioUrl: null,
        previewOnly: false,
        requiresFullAudio: true,
        lyrics: []
      }));

    if (tracks.length === 0) {
      return { success: false, reason: 'no-tracks' };
    }

    return {
      success: true,
      data: {
        name: cleanOptionalString(pl.name),
        owner: cleanOptionalString(pl.owner),
        cover: cleanOptionalString(pl.cover),
        description: cleanOptionalString(pl.description) || 'Shared from Kymo',
        via: 'kymo-share',
        sourceUrl: kymoShareUrl(id),
        fetchedTrackCount: tracks.length,
        trackTotal: tracks.length,
        tracksTruncated: false,
        sourceTrackLimit: null,
        tracks
      }
    };
  } catch (error) {
    if (error?.name === 'AbortError') {
      return { success: false, reason: 'timeout', message: 'Request timed out' };
    }
    return { success: false, reason: 'network-error', message: error?.message || undefined };
  }
}
