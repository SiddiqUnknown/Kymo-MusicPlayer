// Cloudflare Worker for Kymo playlist sharing (`POST /api/playlists`, `GET /api/playlists/:id`, `GET /p/:id`).
// shortcut: no per-IP write rate limit on workers.dev because caches.default is a no-op on workers.dev;
// upgrade to Cloudflare Rate Limiting Binding or Durable Objects if public abuse appears.

const MAX_BODY_BYTES = 512 * 1024;
const MAX_TRACKS = 1500;
const PLAYLIST_NAME_MAX = 60;
const PLAYLIST_DESCRIPTION_MAX = 240;
const ID_LENGTH = 10;
const ID_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const ID_PATTERN = /^[A-Za-z0-9_-]{6,32}$/;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400'
};

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
      ...extraHeaders
    }
  });
}

function generateId() {
  const bytes = new Uint8Array(ID_LENGTH);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < ID_LENGTH; i += 1) {
    out += ID_ALPHABET[bytes[i] % ID_ALPHABET.length];
  }
  return out;
}

function cleanString(value, maxLen) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function sanitizeHttpUrl(value, maxLen = 1024) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function sanitizeTrack(raw, index) {
  if (!raw || typeof raw !== 'object') return null;
  const title = cleanString(raw.title, 200);
  if (!title) return null;
  const artist = cleanString(raw.artist, 160) || 'Unknown Artist';
  const id = cleanString(String(raw.id || ''), 160) || `kymo-track-${index + 1}`;
  const album = cleanString(raw.album, 160) || undefined;
  const rawDuration = Number(raw.duration);
  const duration = Number.isFinite(rawDuration) && rawDuration > 0 && rawDuration < 86400
    ? Math.round(rawDuration)
    : 0;
  const cover = sanitizeHttpUrl(raw.cover);
  const sourcePageUrl = sanitizeHttpUrl(raw.sourcePageUrl);
  const spotifyUri = typeof raw.spotifyUri === 'string' && /^spotify:track:[A-Za-z0-9]+$/.test(raw.spotifyUri.trim())
    ? raw.spotifyUri.trim()
    : undefined;

  const track = { id, title, artist, duration };
  if (album) track.album = album;
  if (cover) track.cover = cover;
  if (sourcePageUrl) track.sourcePageUrl = sourcePageUrl;
  if (spotifyUri) track.spotifyUri = spotifyUri;
  return track;
}

async function readBoundedJson(request) {
  const declaredLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    return { ok: false, status: 413, error: 'payload-too-large' };
  }

  if (!request.body) {
    return { ok: false, status: 400, error: 'empty-body' };
  }

  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel();
        return { ok: false, status: 413, error: 'payload-too-large' };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, status: 400, error: 'read-failed' };
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    const text = new TextDecoder().decode(merged);
    return { ok: true, data: JSON.parse(text) };
  } catch {
    return { ok: false, status: 400, error: 'invalid-json' };
  }
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatDuration(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function safeDecodeParam(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return '';
  }
}

function renderPreviewHtml(playlist, shareUrl) {
  const safeName = escapeHtml(playlist.name);
  const safeDesc = escapeHtml(playlist.description || 'Shared Kymo playlist');
  const safeCover = playlist.cover ? escapeHtml(playlist.cover) : '';
  const total = playlist.tracks.length;
  const previewTracks = playlist.tracks.slice(0, 25);

  const trackRows = previewTracks.map((t, idx) => `
    <li class="track">
      <span class="num">${idx + 1}</span>
      <div class="meta">
        <div class="title">${escapeHtml(t.title)}</div>
        <div class="artist">${escapeHtml(t.artist)}</div>
      </div>
      <span class="dur">${t.duration > 0 ? escapeHtml(formatDuration(t.duration)) : ''}</span>
    </li>`).join('');

  const moreNote = total > previewTracks.length
    ? `<p class="more">+ ${total - previewTracks.length} more songs in Kymo</p>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeName} — Kymo Playlist</title>
  <meta property="og:title" content="${safeName} — Kymo Playlist" />
  <meta property="og:description" content="${total} song${total === 1 ? '' : 's'} • Open in Kymo to import" />
  ${safeCover ? `<meta property="og:image" content="${safeCover}" />` : ''}
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0; min-height: 100vh; padding: 24px 16px 48px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: radial-gradient(circle at top, #1b2820 0%, #0b0d10 60%);
      color: #f4f4f6; display: flex; justify-content: center;
    }
    .card {
      width: min(560px, 100%);
      background: rgba(255,255,255,0.05);
      border: 1px solid rgba(255,255,255,0.1);
      border-radius: 20px; padding: 24px;
      backdrop-filter: blur(18px);
    }
    .hero { display: flex; gap: 18px; align-items: center; }
    .cover {
      width: 96px; height: 96px; border-radius: 14px; object-fit: cover;
      background: #1a1d24; flex-shrink: 0; border: 1px solid rgba(255,255,255,0.1);
    }
    .eyebrow { font-size: 11px; letter-spacing: 0.12em; text-transform: uppercase; color: #1db954; font-weight: 700; }
    h1 { margin: 4px 0 6px; font-size: 22px; line-height: 1.25; }
    .sub { margin: 0; color: #a1a1aa; font-size: 13.5px; line-height: 1.4; }
    .cta {
      margin-top: 20px; display: flex; flex-direction: column; gap: 10px;
      padding: 14px; border-radius: 14px; background: rgba(29,185,84,0.1);
      border: 1px solid rgba(29,185,84,0.28);
    }
    .btn {
      appearance: none; border: 0; border-radius: 999px; cursor: pointer;
      background: #1db954; color: #05130a; font-weight: 700; font-size: 14px;
      padding: 12px 18px; width: 100%;
    }
    .btn:active { transform: scale(0.99); }
    .hint { margin: 0; font-size: 12.5px; color: #cbd5e1; text-align: center; }
    ul { list-style: none; padding: 0; margin: 20px 0 0; }
    .track {
      display: flex; align-items: center; gap: 12px;
      padding: 10px 6px; border-bottom: 1px solid rgba(255,255,255,0.06);
    }
    .num { width: 24px; text-align: right; color: #a1a1aa; font-size: 12.5px; flex-shrink: 0; }
    .meta { min-width: 0; flex: 1; }
    .title { font-size: 14px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .artist { font-size: 12.5px; color: #a1a1aa; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .dur { font-size: 12px; color: #a1a1aa; flex-shrink: 0; }
    .more { text-align: center; color: #a1a1aa; font-size: 13px; margin: 14px 0 0; }
  </style>
</head>
<body>
  <main class="card">
    <div class="hero">
      ${safeCover ? `<img class="cover" src="${safeCover}" alt="" />` : '<div class="cover" aria-hidden="true"></div>'}
      <div>
        <div class="eyebrow">Kymo Shared Playlist</div>
        <h1>${safeName}</h1>
        <p class="sub">${safeDesc} • ${total} song${total === 1 ? '' : 's'}</p>
      </div>
    </div>
    <div class="cta">
      <button id="copy-btn" class="btn" type="button">Copy Playlist Link</button>
      <p class="hint">Open Kymo &rarr; <strong>Import Links</strong> &rarr; paste this link to import instantly.</p>
    </div>
    <ul>${trackRows}</ul>
    ${moreNote}
  </main>
  <script>
    const btn = document.getElementById('copy-btn');
    const url = ${JSON.stringify(shareUrl).replace(/</g, '\\u003c')};
    btn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(url);
        btn.textContent = 'Link Copied! Paste in Kymo';
      } catch {
        prompt('Copy this playlist link:', url);
      }
    });
  </script>
</body>
</html>`;
}

export default {
  async fetch(request, env) {
    let pathname = '';
    try {
      const url = new URL(request.url);
      pathname = url.pathname;

      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }

      if (request.method === 'GET' && pathname === '/health') {
        return jsonResponse({ ok: true, service: 'kymo-share' });
      }

      if (request.method === 'POST' && pathname === '/api/playlists') {
        const parsed = await readBoundedJson(request);
        if (!parsed.ok) {
          return jsonResponse({ ok: false, error: parsed.error }, parsed.status);
        }

        const payload = parsed.data;
        if (!payload || typeof payload !== 'object') {
          return jsonResponse({ ok: false, error: 'invalid-payload' }, 400);
        }

        const name = cleanString(payload.name, PLAYLIST_NAME_MAX);
        if (!name) {
          return jsonResponse({ ok: false, error: 'name-required' }, 400);
        }

        const rawTracks = Array.isArray(payload.tracks) ? payload.tracks : [];
        if (rawTracks.length === 0) {
          return jsonResponse({ ok: false, error: 'tracks-required' }, 400);
        }
        if (rawTracks.length > MAX_TRACKS) {
          return jsonResponse({ ok: false, error: 'too-many-tracks', maxTracks: MAX_TRACKS }, 400);
        }

        const tracks = [];
        for (let i = 0; i < rawTracks.length; i += 1) {
          const clean = sanitizeTrack(rawTracks[i], i);
          if (clean) tracks.push(clean);
        }

        if (tracks.length === 0) {
          return jsonResponse({ ok: false, error: 'no-valid-tracks' }, 400);
        }

        const description = cleanString(payload.description, PLAYLIST_DESCRIPTION_MAX);
        const owner = cleanString(payload.owner, 80) || undefined;
        const cover = sanitizeHttpUrl(payload.cover) || tracks.find((t) => t.cover)?.cover;

        let id = generateId();
        // Guard against rare random collision.
        const existing = await env.KYMO_PLAYLISTS.get(id);
        if (existing !== null) {
          id = generateId();
        }

        const record = {
          version: 1,
          id,
          name,
          description,
          ...(owner ? { owner } : {}),
          ...(cover ? { cover } : {}),
          createdAt: new Date().toISOString(),
          tracks
        };

        await env.KYMO_PLAYLISTS.put(id, JSON.stringify(record));
        const shareUrl = `${url.origin}/p/${id}`;

        console.log(JSON.stringify({ event: 'playlist_shared', id, trackCount: tracks.length }));
        return jsonResponse({ ok: true, id, url: shareUrl, trackCount: tracks.length }, 201);
      }

      const apiMatch = pathname.match(/^\/api\/playlists\/([^/]+)$/);
      if (request.method === 'GET' && apiMatch) {
        const id = safeDecodeParam(apiMatch[1]);
        if (!ID_PATTERN.test(id)) {
          return jsonResponse({ ok: false, error: 'invalid-id' }, 400);
        }

        const record = await env.KYMO_PLAYLISTS.get(id, 'json');
        if (!record) {
          return jsonResponse({ ok: false, error: 'not-found' }, 404);
        }

        return jsonResponse(
          { ok: true, playlist: record },
          200,
          { 'Cache-Control': 'public, max-age=300' }
        );
      }

      const pageMatch = pathname.match(/^\/p\/([^/]+)$/);
      if (request.method === 'GET' && pageMatch) {
        const id = safeDecodeParam(pageMatch[1]);
        if (!ID_PATTERN.test(id)) {
          return new Response('Invalid playlist link', { status: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
        }

        const record = await env.KYMO_PLAYLISTS.get(id, 'json');
        if (!record) {
          return new Response('Playlist not found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
        }

        const html = renderPreviewHtml(record, `${url.origin}/p/${id}`);
        return new Response(html, {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'public, max-age=300',
            'X-Content-Type-Options': 'nosniff'
          }
        });
      }

      return jsonResponse({ ok: false, error: 'not-found' }, 404);
    } catch (err) {
      console.error(JSON.stringify({ event: 'worker_error', path: pathname, error: err?.message || String(err) }));
      if (pathname.startsWith('/p/')) {
        return new Response('Internal server error', { status: 500, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      }
      return jsonResponse({ ok: false, error: 'internal-error' }, 500);
    }
  }
};
