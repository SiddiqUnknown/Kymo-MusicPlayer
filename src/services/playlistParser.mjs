import { extractKymoPlaylistId, isKymoShareUrl, kymoShareUrl } from './kymoShare.js';

// The address forms YouTube uses: a watch link, a live link, shorts, a
// playlist, an embed, a channel, and the short youtu.be form.
//
// A regex rather than a look for the word "youtube": that matched domains
// that merely end in it, and it knew nothing about which form of the address
// it was being handed.
const YOUTUBE_URL = /^(?:https?:\/\/)?(?:[\w-]+\.)*(?:youtube\.com|youtube-nocookie\.com)\/(?:watch\?|watch\/|live\/|shorts\/|embed\/|v\/|playlist|channel\/|c\/|@)|^https?:\/\/youtu\.be\//i;

/** Whether the link is a YouTube one, in any of its forms. */
export function isYoutubeUrl(url) {
  return YOUTUBE_URL.test(String(url || '').trim());
}

/**
 * Normalizes YouTube video addresses (/live/ID, /shorts/ID, youtu.be/ID,
 * m.youtube.com/watch?v=ID) to the canonical watch URL so every other part of
 * the app (resolver, cache key, deduplication, identity) speaks one form.
 */
export function normalizeYoutubeUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) return raw;

  const liveOrShorts = raw.match(
    /^(?:https?:\/\/)?(?:www\.|m\.)?youtube\.com\/(?:live|shorts)\/([A-Za-z0-9_-]+)/i
  );
  if (liveOrShorts) {
    return `https://www.youtube.com/watch?v=${liveOrShorts[1]}`;
  }

  const shortLink = raw.match(/^(?:https?:\/\/)?youtu\.be\/([A-Za-z0-9_-]+)/i);
  if (shortLink) {
    return `https://www.youtube.com/watch?v=${shortLink[1]}`;
  }

  try {
    const withScheme = /^(?:www\.|m\.)?youtube\.com\//i.test(raw) ? `https://${raw}` : raw;
    const parsed = new URL(withScheme);
    const host = parsed.hostname.toLowerCase();
    if (host === 'youtube.com' || host === 'www.youtube.com' || host === 'm.youtube.com') {
      if (parsed.pathname === '/watch') {
        const videoId = parsed.searchParams.get('v')?.trim();
        if (videoId) {
          return `https://www.youtube.com/watch?v=${videoId}`;
        }
      }
      if (parsed.pathname === '/playlist') {
        const listId = parsed.searchParams.get('list')?.trim();
        if (listId) {
          return `https://www.youtube.com/playlist?list=${listId}`;
        }
      }
    }
  } catch {
    // Non-URL strings pass through untouched.
  }

  return raw;
}

/**
 * Splits pasted text containing one or more playlist/video URLs separated by
 * newlines, whitespace, or commas into unique normalized URLs.
 */
export function extractImportUrls(input) {
  const raw = String(input || '').trim();
  if (!raw) return [];

  const tokens = raw.split(/[\s,]+/);
  const seen = new Set();
  const urls = [];

  for (const part of tokens) {
    const cleaned = part.replace(/^[<("'[]+|[>)"'\];]+$/g, '').trim();
    if (!cleaned) continue;

    let candidate = cleaned;
    if (/^(?:(?:www\.|m\.)?youtube\.com\/|youtu\.be\/|open\.spotify\.com\/|kymo-share\.kymo-music\.workers\.dev\/)/i.test(candidate)) {
      candidate = `https://${candidate}`;
    }

    if (!/^https?:\/\//i.test(candidate) && !/^spotify:/i.test(candidate) && !/^kymo:\/\//i.test(candidate)) {
      continue;
    }

    const kymoId = extractKymoPlaylistId(candidate);
    const normalized = kymoId ? kymoShareUrl(kymoId) : normalizeYoutubeUrl(candidate);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    urls.push(normalized);
  }

  return urls;
}

export function detectSource(url) {
  if (isKymoShareUrl(url)) return 'Kymo';
  const value = String(url || '').toLowerCase();
  if (value.includes('spotify.com') || value.startsWith('spotify:')) return 'Spotify';
  if (isYoutubeUrl(url)) return 'YouTube';
  if (value.includes('soundcloud')) return 'SoundCloud';
  if (value.includes('bandcamp')) return 'BandCamp';
  return 'unknown';
}

export function extractSpotifyPlaylistId(url) {
  const raw = String(url || '').trim();
  if (!raw) return null;

  if (raw.startsWith('spotify:')) {
    const match = raw.match(/playlist:([A-Za-z0-9]+)/);
    return match ? match[1] : null;
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }

  if (!parsed.hostname.endsWith('spotify.com')) return null;

  const pathMatch = parsed.pathname.match(/\/(?:intl-[a-z-]+\/)?playlist\/([A-Za-z0-9]+)/);
  if (pathMatch) return pathMatch[1];

  const queryMatch = parsed.searchParams.get('playlist');
  if (queryMatch && /^[A-Za-z0-9]+$/.test(queryMatch)) return queryMatch;

  const embeddedMatch = raw.match(/open\.spotify\.com\/embed\/playlist\/([A-Za-z0-9]+)/);
  return embeddedMatch ? embeddedMatch[1] : null;
}

export function spotifyOembedUrl(url) {
  return `https://open.spotify.com/oembed?url=${encodeURIComponent(url)}`;
}

/**
 * The track id out of a Spotify track link, or null when the link is not one.
 *
 * A track link imports as a single song rather than a playlist, so telling the
 * two apart has to happen before anything is fetched.
 */
export function extractSpotifyTrackId(url) {
  const raw = String(url || '').trim();
  if (!raw) return null;

  if (raw.startsWith('spotify:')) {
    const match = raw.match(/track:([A-Za-z0-9]+)/);
    return match ? match[1] : null;
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }

  if (!parsed.hostname.endsWith('spotify.com')) return null;
  const match = parsed.pathname.match(/\/(?:intl-[a-z-]+\/)?track\/([A-Za-z0-9]+)/);
  if (match) return match[1];
  const embedded = raw.match(/open\.spotify\.com\/embed\/track\/([A-Za-z0-9]+)/);
  return embedded ? embedded[1] : null;
}

/**
 * Spotify's public oEmbed payload, reduced to what a song record needs.
 *
 * oEmbed needs no key and no OAuth, which is the whole reason a track link is
 * importable without the Web API token a playlist import requires.
 */
export function parseTrackOembedPayload(payload) {
  const title = String(payload?.title || '').trim();
  if (!title) return null;

  // Spotify's oEmbed omits author_name for track links (it only fills it in
  // for playlists and albums), so the artist is usually null here and comes
  // from the YouTube upload that gets matched instead.
  let cleanTitle = title;
  const author = String(payload?.author_name || '').trim();
  if (!author && title.includes(' - ')) {
    const [head, ...rest] = title.split(' - ');
    cleanTitle = rest.join(' - ').trim();
  }

  return {
    title: cleanTitle,
    artist: author || null,
    cover: String(payload?.thumbnail_url || '').trim() || undefined,
    provider: String(payload?.provider_name || 'Spotify').trim()
  };
}

export function spotifyEmbedUrl(playlistId) {
  return `https://open.spotify.com/embed/playlist/${playlistId}`;
}

function readNextData(html) {
  if (typeof html !== 'string' || html.length === 0) return null;
  const match = html.match(/<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

export function extractPlaylistEntityFromEmbedHtml(html) {
  const nextData = readNextData(html);
  if (!nextData) return null;
  return nextData?.props?.pageProps?.state?.data?.entity ?? null;
}

export function extractEmbedStatus(html) {
  const nextData = readNextData(html);
  const pageProps = nextData?.props?.pageProps;
  if (!pageProps) return null;
  return {
    status: typeof pageProps.status === 'number' ? pageProps.status : null,
    title: typeof pageProps.title === 'string' ? pageProps.title : undefined,
    description: typeof pageProps.description === 'string' ? pageProps.description : undefined
  };
}

// The Spotify embed surface returns at most this many tracks for a playlist.
// It is used to *detect* truncation, never to slice the parsed result.
export const SPOTIFY_EMBED_TRACK_CAP = 100;

function isTrackLike(value) {
  if (!value || typeof value !== 'object') return false;
  if (value.entityType === 'track' || typeof value.audioPreview === 'object') return true;
  if (typeof value.name === 'string' && Array.isArray(value.artists)) return true;
  return typeof value.uri === 'string' && value.uri.startsWith('spotify:track:');
}

function unwrapTrack(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (entry.track && typeof entry.track === 'object' && !Array.isArray(entry.track)) return unwrapTrack(entry.track);
  return entry;
}

function collectTracks(node, found, depth = 0) {
  if (!node || depth > 20) return;

  if (Array.isArray(node)) {
    const mapped = node.map(unwrapTrack).filter(isTrackLike);
    if (mapped.length >= 3 && mapped.length / node.length > 0.5) {
      found.push(...mapped);
    }
    for (const child of node) collectTracks(child, found, depth + 1);
    return;
  }

  if (typeof node === 'object') {
    for (const value of Object.values(node)) collectTracks(value, found, depth + 1);
  }
}

// Keeps every distinct track present in the payload, in playlist order.
// The playlist's own trackList is authoritative; other track-bearing arrays in
// the payload are appended afterwards so nothing available is silently dropped.

export function extractTracksFromEmbedHtml(html) {
  const nextData = readNextData(html);
  const entity = nextData?.props?.pageProps?.state?.data?.entity ?? null;

  const ordered = [];
  const extras = [];

  if (Array.isArray(entity?.trackList)) {
    ordered.push(...entity.trackList.map(unwrapTrack).filter(isTrackLike));
  }
  collectTracks(nextData, extras);

  const seen = new Set();
  const tracks = [];

  for (const track of [...ordered, ...extras]) {
    const id = track.uri || track.id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    tracks.push(track);
  }

  return tracks;
}

function artistNames(track) {
  if (typeof track?.subtitle === 'string' && track.subtitle && track.subtitle !== 'Spotify') {
    return track.subtitle;
  }
  if (Array.isArray(track?.artists)) {
    const names = track.artists.map(a => (typeof a === 'string' ? a : a?.name)).filter(Boolean);
    if (names.length) return names.join(', ');
  }
  if (typeof track?.artist === 'string') return track.artist;
  return 'Unknown Artist';
}

// Album art for this track only. The embed payload carries it under several
// names depending on how the page was rendered, and getting this wrong is what
// used to paint the playlist's own cover on every row.
function coverFromTrack(track) {
  // Web API shape: the largest image is the only one worth showing in a card.
  const webApiImages = track?.album?.images;
  if (Array.isArray(webApiImages) && webApiImages.length) {
    const largest = webApiImages
      .filter(image => typeof image?.url === 'string' && image.url.trim())
      .sort((a, b) => (Number(b?.width) || 0) - (Number(a?.width) || 0))[0];
    if (largest?.url) return largest.url;
  }

  const visual = track?.visualIdentity?.image;
  if (Array.isArray(visual) && visual.length) return visual.at(-1)?.url;

  const art = track?.albumOfTrack?.coverArt || track?.coverArt;
  if (typeof art?.url === 'string' && art.url.trim()) return art.url;
  if (Array.isArray(art?.sources) && art.sources.length) {
    const preferred = art.sources
      .filter(source => typeof source?.url === 'string' && source.url.trim())
      .sort((a, b) => (Number(b?.width) || 0) - (Number(a?.width) || 0))[0];
    if (preferred?.url) return preferred.url;
  }

  if (typeof track?.thumbnail?.url === 'string' && track.thumbnail.url.trim()) return track.thumbnail.url;

  return undefined;
}

function previewUrl(track) {
  const preview = track?.audioPreview;
  if (typeof preview === 'string') return preview;
  if (typeof preview?.url === 'string') return preview.url;
  return undefined;
}

function durationSeconds(track) {
  const raw = track?.duration?.totalMilliseconds ?? track?.duration_ms ?? track?.duration;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0;
  return raw > 10000 ? Math.round(raw / 1000) : Math.round(raw);
}

export function normalizeSpotifyPlaylist(input) {
  const { playlistId, oembed, embedHtml, tracks, entity } = input || {};
  const playlistEntity = entity ?? extractPlaylistEntityFromEmbedHtml(embedHtml) ?? null;
  const rawTracks = tracks ?? (embedHtml ? extractTracksFromEmbedHtml(embedHtml) : []);
  const playlistCover = playlistEntity?.coverArt?.url
    ?? (Array.isArray(playlistEntity?.coverArt?.sources) ? playlistEntity.coverArt.sources.at(-1)?.url : undefined)
    ?? playlistEntity?.visualIdentity?.image?.at?.(-1)?.url
    ?? oembed?.cover;
  const owner = playlistEntity?.owner?.name ?? playlistEntity?.subtitle ?? oembed?.owner;

  // The embed surface stops at SPOTIFY_EMBED_TRACK_CAP and exposes no total,
  // so a full-size result only proves completeness for smaller playlists.
  const hitsEmbedCap = rawTracks.length >= SPOTIFY_EMBED_TRACK_CAP;

  return {
    name: playlistEntity?.name ?? oembed?.title ?? null,
    owner: owner && owner !== 'Spotify' ? owner : (oembed?.owner ?? null),
    cover: playlistCover,
    description: oembed?.owner
      ? `Imported from Spotify by ${oembed.owner}`
      : 'Imported from Spotify',
    fetchedTrackCount: rawTracks.length,
    trackTotal: null,
    tracksTruncated: hitsEmbedCap,
    sourceTrackLimit: hitsEmbedCap ? SPOTIFY_EMBED_TRACK_CAP : null,
    tracks: rawTracks.map((track, index) => ({
      id: track.uri || track.id || `spotify-${playlistId}-${index}`,
      title: track.title || track.name || `Track ${index + 1}`,
      artist: artistNames(track),
      album: track.albumOfTrack?.name || track.album?.name || undefined,
      duration: durationSeconds(track),
      // No playlist-cover fallback: a track with no art of its own must look
      // like it is missing one, not like every other row in the list.
      cover: coverFromTrack(track),
      spotifyUri: track.uri || undefined,
      audioUrl: previewUrl(track),
      previewOnly: Boolean(previewUrl(track)),
      requiresFullAudio: true,
      lyrics: []
    }))
  };
}

export function parseOembedPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  return {
    title: typeof payload.title === 'string' ? payload.title : undefined,
    owner: typeof payload.author_name === 'string' ? payload.author_name : undefined,
    cover: typeof payload.thumbnail_url === 'string' ? payload.thumbnail_url : undefined
  };
}
