const VIDEO_PLAYBACK_EXPIRE_SKEW_MS = 60 * 1000;

/**
 * Parses a URL safely, returning null for malformed or empty values.
 * @param {unknown} url
 * @returns {URL|null}
 */
function parseHttpUrl(url) {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed);
  } catch {
    return null;
  }
}

/**
 * Returns true if the URL is a short-lived streaming CDN URL (e.g. YouTube googlevideo).
 * @param {unknown} url
 * @returns {boolean}
 */
export function isEphemeralStreamUrl(url) {
  const parsed = parseHttpUrl(url);
  if (!parsed) return false;
  const host = parsed.hostname.toLowerCase();
  if (host === 'googlevideo.com' || host.endsWith('.googlevideo.com')) {
    return true;
  }
  return parsed.pathname.toLowerCase().includes('/videoplayback') && parsed.searchParams.has('expire');
}

/**
 * Returns true if the URL carries an `expire` query parameter that is expired or within 60s of expiry.
 * Returns false for URLs without a numeric positive `expire` parameter.
 * @param {unknown} url
 * @param {number} [nowMs]
 * @returns {boolean}
 */
export function isExpiredStreamUrl(url, nowMs = Date.now()) {
  const parsed = parseHttpUrl(url);
  if (!parsed) return false;
  const rawExpire = parsed.searchParams.get('expire');
  if (!rawExpire) return false;
  const expireSeconds = Number(rawExpire);
  if (!Number.isFinite(expireSeconds) || expireSeconds <= 0) return false;
  return expireSeconds * 1000 <= nowMs + VIDEO_PLAYBACK_EXPIRE_SKEW_MS;
}

/**
 * Returns an immutable copy safe for playlist persistence, stripping ephemeral or offline-bound fields.
 * @param {object} track
 * @returns {object}
 */
export function sanitizeTrackForStorage(track) {
  if (!track || typeof track !== 'object') return track;
  if (!isEphemeralStreamUrl(track.audioUrl) && track.offline !== true) {
    return track;
  }
  const rest = { ...track };
  delete rest.fullLength;
  delete rest.resolvedProvider;
  delete rest.offline;
  return {
    ...rest,
    audioUrl: null,
    previewOnly: false,
    requiresFullAudio: true
  };
}
