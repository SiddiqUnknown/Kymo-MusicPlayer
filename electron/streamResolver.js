const http = require('node:http');
const https = require('node:https');
const { runYtDlp, resolveYtDlpCommand } = require('./ytDlp.js');

const DEFAULT_INVIDIOUS = [
  'https://invidious.f5.si',
  'https://invidious.nerdvpn.de',
  'https://yewtu.be'
];

const DEFAULT_PIPED = [
  'https://api.piped.video',
  'https://api.piped.private.coffee',
  'https://pipedapi.kavin.rocks'
];

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const REQUEST_TIMEOUT_MS = 8000;
const MAX_CANDIDATES = 2;
const MAX_INSTANCES_PER_PROVIDER = 4;

// Instance health. Public Invidious and Piped instances go down, rate limit, or
// start answering with an empty body, and they stay that way for minutes at a
// time. Walking a dead list one by one is what made a failed resolution take
// 26 seconds: three Invidious instances tried in sequence, three Piped instances
// after them, and an 8 second instance-discovery fetch in front of all of it.
//
// Nothing is removed. An instance that stops failing is used again as soon as
// its cooldown expires, and one supplied through SIDDTIFY_INVIDIOUS_INSTANCES or
// SIDDTIFY_PIPED_INSTANCES is treated exactly like any other.
const INSTANCE_FAILURE_LIMIT = 3;
const INSTANCE_COOLDOWN_MS = 10 * 60 * 1000;
// The discovery listing barely changes, and it was being fetched on every single
// resolution just to fill the fourth slot.
const INSTANCE_DISCOVERY_TTL_MS = 60 * 60 * 1000;

/** host -> { failures, blockedUntil } */
const instanceHealth = new Map();
let discoveredInstances = null;

function instanceBlocked(base) {
  const health = instanceHealth.get(base);
  return Boolean(health?.blockedUntil && Date.now() < health.blockedUntil);
}

function recordInstanceFailure(base) {
  const health = instanceHealth.get(base) || { failures: 0, blockedUntil: 0 };
  health.failures += 1;
  if (health.failures >= INSTANCE_FAILURE_LIMIT) {
    health.blockedUntil = Date.now() + INSTANCE_COOLDOWN_MS;
    // Start over after the cooldown, so a long outage is retried rather than
    // leaving the instance permanently sidelined.
    health.failures = 0;
  }
  instanceHealth.set(base, health);
}

function recordInstanceSuccess(base) {
  instanceHealth.delete(base);
}

function resetInstanceHealth() {
  instanceHealth.clear();
}

/**
 * Tries every candidate at once and returns the first that answers.
 *
 * The chain used to walk the list in order, which made its cost the sum of
 * every instance's timeout instead of the slowest one. That ordering only pays
 * off when the first instance works, and the whole point of this function is the
 * case where they do not.
 */
function raceInstances(bases, label, attempts, run) {
  const candidates = bases.filter((base) => !instanceBlocked(base));
  const skipped = bases.length - candidates.length;

  if (skipped > 0) {
    attempts.push(`${label}: ${skipped} instance(s) skipped, recently failing`);
  }
  if (candidates.length === 0) return Promise.resolve(null);

  return new Promise((resolve) => {
    let pending = candidates.length;
    let settled = false;

    const attemptOne = async (base) => {
      try {
        const resolved = await run(base);
        if (settled) return;
        if (resolved) {
          recordInstanceSuccess(base);
          settled = true;
          resolve(resolved);
          return;
        }
        recordInstanceFailure(base);
        attempts.push(`${label}:${base}:no-match`);
      } catch (error) {
        recordInstanceFailure(base);
        attempts.push(`${label}:${base}:${error.message}`);
      } finally {
        pending -= 1;
        if (pending === 0 && !settled) {
          settled = true;
          resolve(null);
        }
      }
    };

    for (const base of candidates) attemptOne(base);
  });
}

function envList(name) {
  return String(process.env[name] || '')
    .split(',')
    .map(value => value.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

function normalize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function titleTokens(text) {
  return new Set(normalize(text).split(' ').filter(token => token.length > 2));
}

function scoreCandidate(candidateTitle, candidateDuration, wanted) {
  const candidateTokens = titleTokens(candidateTitle);
  const wantedTokens = titleTokens(wanted.title);
  if (wantedTokens.size === 0 || candidateTokens.size === 0) return 0;

  let overlap = 0;
  for (const token of candidateTokens) {
    if (wantedTokens.has(token)) overlap++;
  }
  let score = overlap / wantedTokens.size;

  if (wanted.artist) {
    const haystack = normalize(candidateTitle);
    if (haystack.includes(normalize(wanted.artist))) score += 0.25;
  }

  if (wanted.durationSeconds > 0 && candidateDuration > 0) {
    const drift = Math.abs(candidateDuration - wanted.durationSeconds) / wanted.durationSeconds;
    if (drift <= 0.08) score += 0.25;
    else if (drift > 0.25) score -= 0.4;
  }

  if (/(official|audio|lyric|visualizer|cover|remix|live)/i.test(candidateTitle)) score -= 0.08;
  if (/(lirik|terjemahan|subtitle|subtitle|日本語|和訳|lyrics?\s*(video|translation))/i.test(candidateTitle)) score -= 0.3;
  if (/official/i.test(candidateTitle)) score += 0.12;

  return score;
}

async function fetchJson(url, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'en', ...headers }
    });
    if (!response.ok) {
      const error = new Error(`HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

const YT_DLP_AUDIO_FORMAT = 'bestaudio[protocol^=http][protocol!*=m3u8][protocol!*=dash][acodec!=none]/bestaudio[acodec!=none]/best[protocol^=http][protocol!*=m3u8][acodec!=none]/best';
const YT_DLP_ANDROID_FORMAT = 'bestaudio[protocol^=http][protocol!*=m3u8]/best[protocol^=http][protocol!*=m3u8]';
const PROBE_BACKOFF_MS = [1000, 1200, 1500, 1800, 2000];

// iTunes previews are 30 seconds, so anything in that range is a clip and not
// the track. A source that reports its duration in this window is rejected and
// the next candidate/provider gets a turn; one that reports nothing is left for
// the player's own metadata check to judge.
const MIN_FULL_AUDIO_SECONDS = 35;
const isPreviewLength = (seconds, expectedDurationSeconds = 0) => {
  const expected = Number(expectedDurationSeconds);
  if (Number.isFinite(expected) && expected > 0 && expected < MIN_FULL_AUDIO_SECONDS) {
    return false;
  }
  const value = Number(seconds);
  return Number.isFinite(value) && value > 0 && value < MIN_FULL_AUDIO_SECONDS;
};

// A stream URL that is missing or blank is a failed attempt, not a result.
function usableUrl(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function isDirectHttpPlayableFormat(format) {
  const url = usableUrl(format?.url);
  if (!url || !/^https?:\/\//i.test(url)) return false;
  if (String(format?.ext || '').toLowerCase() === 'mhtml') return false;
  const proto = String(format?.protocol || '').toLowerCase();
  if (proto.includes('m3u8') || proto.includes('dash')) return false;
  if (url.toLowerCase().includes('.m3u8')) return false;
  if (format?.acodec && String(format.acodec).toLowerCase() === 'none') return false;
  return true;
}

function pickBestAudioUrl(entry) {
  const formats = Array.isArray(entry?.formats) ? entry.formats : [];
  // Storyboards (mhtml) and HLS manifests (m3u8) are excluded so <audio> only
  // receives direct progressive HTTP audio/media URLs it can play reliably.
  const playable = formats.filter(isDirectHttpPlayableFormat);
  const audioOnly = playable.filter((format) => (
    format?.acodec
    && format.acodec !== 'none'
    && String(format?.vcodec || 'none') === 'none'
  ));
  const pool = audioOnly.length ? audioOnly : playable;
  const best = pool.sort((a, b) => (b.abr || b.tbr || b.abitrate || 0) - (a.abr || a.tbr || a.abitrate || 0))[0];
  if (usableUrl(best?.url)) return usableUrl(best.url);
  return isDirectHttpPlayableFormat(entry) ? usableUrl(entry.url) : null;
}

function sleepWithSignal(ms, signal) {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    let timer;
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function probeStreamUrl(targetUrl, { signal, timeoutMs = 6000, maxRedirects = 5 } = {}) {
  const attemptProbe = (url, redirectsLeft) => new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ status: 0, aborted: true });
      return;
    }

    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      resolve({ status: 0, reason: 'invalid-url' });
      return;
    }

    const transport = parsed.protocol === 'http:' ? http : https;
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve(outcome);
    };

    const req = transport.request(parsed, {
      method: 'GET',
      family: 4,
      timeout: timeoutMs,
      headers: {
        'User-Agent': USER_AGENT,
        Range: 'bytes=0-1023'
      }
    }, (res) => {
      const status = Number(res.statusCode) || 0;
      const location = res.headers?.location;
      const contentType = String(res.headers?.['content-type'] || '').toLowerCase();
      res.destroy();

      if ([301, 302, 303, 307, 308].includes(status) && location && redirectsLeft > 0) {
        let nextUrl;
        try {
          nextUrl = new URL(location, parsed).toString();
        } catch {
          finish({ status, contentType });
          return;
        }
        attemptProbe(nextUrl, redirectsLeft - 1).then(finish);
        return;
      }

      finish({ status, contentType });
    });

    const onAbort = () => {
      req.destroy();
      finish({ status: 0, aborted: true });
    };

    req.on('timeout', () => {
      req.destroy();
      finish({ status: 0, reason: 'probe-timeout' });
    });
    req.on('error', (error) => {
      finish({ status: 0, reason: error?.code || error?.message || 'probe-error' });
    });

    signal?.addEventListener('abort', onAbort, { once: true });
    req.end();
  });

  return attemptProbe(targetUrl, maxRedirects);
}

async function waitForStreamReady(url, { signal, delaysMs = PROBE_BACKOFF_MS, probeFn = probeStreamUrl } = {}) {
  for (let attempt = 0; attempt <= delaysMs.length; attempt++) {
    if (signal?.aborted) return { ok: false, aborted: true };

    const res = await probeFn(url, { signal });
    if (res?.aborted || signal?.aborted) return { ok: false, aborted: true };

    if (res?.status === 200 || res?.status === 206) {
      const ct = String(res.contentType || '').toLowerCase();
      if (ct.startsWith('text/') || ct.includes('mpegurl')) {
        return { ok: false, reason: 'non-media-content-type' };
      }
      return { ok: true };
    }

    if (res?.status === 403 && attempt < delaysMs.length) {
      const slept = await sleepWithSignal(delaysMs[attempt], signal);
      if (!slept) return { ok: false, aborted: true };
      continue;
    }

    return {
      ok: false,
      reason: res?.status ? `http-${res.status}` : (res?.reason || 'probe-failed')
    };
  }
  return { ok: false, reason: 'http-403' };
}

// Search engines match far better on a clean title. Bracketed qualifiers are
// the usual culprit - "(Remastered)", "(feat. X)", "[Official Video]" - and so
// are stray symbols. Letters and digits of every script are kept so non-Latin
// titles survive intact. Shared with the lyrics lookup so both match the same
// way.
const { sanitizeTitleForSearch } = require('./titleMatch.js');

// Ordered search attempts. Prioritises "Official Audio" and Topic channels
// first to avoid music-video intros that shift lyrics.
function buildSearchQueries(wanted) {
  const title = String(wanted?.title || '').replace(/"/g, '').trim();
  const artist = String(wanted?.artist || '').replace(/"/g, '').trim();
  const cleaned = sanitizeTitleForSearch(title).replace(/"/g, '').trim();

  const candidates = [
    `ytsearch1:${cleaned} ${artist} Official Audio`,
    `ytsearch1:${cleaned} ${artist} Topic`,
    `ytsearch1:${title} ${artist}`,
    `ytsearch1:${cleaned} ${artist} Audio`
  ];

  const queries = [];
  for (const candidate of candidates) {
    const query = candidate.replace(/\s+/g, ' ').trim();
    if (query && !queries.includes(query)) queries.push(query);
  }
  return queries;
}

function isLiveEntry(entry) {
  if (entry?.is_live === true) return true;
  const liveStatus = String(entry?.live_status || '').toLowerCase();
  return liveStatus === 'is_live' || liveStatus === 'is_upcoming';
}

async function runYtDlpJson(args, signal) {
  const jsonRun = await runYtDlp(args, { timeoutMs: 30000, signal });
  if (!jsonRun.ok) {
    return { ok: false, reason: jsonRun.reason, stderr: jsonRun.stderr };
  }
  try {
    const parsed = JSON.parse(jsonRun.stdout);
    return { ok: true, entry: parsed?.entries?.[0] ?? parsed };
  } catch (error) {
    console.warn('[StreamResolver] yt-dlp JSON parse failed:', error.message);
    return { ok: false, reason: 'yt-dlp-invalid-json', stderr: error.message };
  }
}

async function tryYtDlpCandidate(entry, provider, signal, expectedDurationSeconds) {
  if (!entry || isLiveEntry(entry)) {
    return { ok: false, reason: 'live-or-missing' };
  }
  const durationSeconds = Number(entry?.duration) || null;
  if (isPreviewLength(durationSeconds, expectedDurationSeconds)) {
    return { ok: false, reason: 'preview-length' };
  }
  const url = pickBestAudioUrl(entry);
  if (!url) {
    return { ok: false, reason: 'no-playable-url' };
  }
  const readiness = await waitForStreamReady(url, { signal });
  if (readiness.aborted) {
    return { ok: false, reason: 'aborted' };
  }
  if (!readiness.ok) {
    return { ok: false, reason: readiness.reason };
  }
  return {
    ok: true,
    resolved: {
      audioUrl: url,
      provider,
      title: entry?.title || null,
      durationSeconds,
      matchedTitle: entry?.title || null
    }
  };
}

async function runYtDlpQuery(query, signal, { expectedDurationSeconds = 0 } = {}) {
  const baseArgs = ['-4', '--no-warnings', '--no-playlist', '--no-config', '--ignore-config', '--socket-timeout', '15'];

  const defaultRun = await runYtDlpJson([...baseArgs, '-f', YT_DLP_AUDIO_FORMAT, '-J', query], signal);
  if (defaultRun.reason === 'aborted') {
    return { ok: false, reason: 'aborted', stderr: defaultRun.stderr };
  }

  let discoveredPageUrl = null;
  let lastFailure = defaultRun;

  if (defaultRun.ok) {
    discoveredPageUrl = usableUrl(defaultRun.entry?.webpage_url);
    const attempt = await tryYtDlpCandidate(defaultRun.entry, 'yt-dlp', signal, expectedDurationSeconds);
    if (attempt.ok || attempt.reason === 'aborted') return attempt;
    lastFailure = attempt;
  }

  // Default tv_samsung streams occasionally stay HTTP 403 behind pre-roll ad
  // gates or missing PO tokens; android returns an immediately playable stream.
  const androidTarget = discoveredPageUrl || query;
  const androidRun = await runYtDlpJson(
    [...baseArgs, '--extractor-args', 'youtube:player_client=android', '-f', YT_DLP_ANDROID_FORMAT, '-J', androidTarget],
    signal
  );
  if (androidRun.reason === 'aborted') {
    return { ok: false, reason: 'aborted', stderr: androidRun.stderr };
  }
  if (androidRun.ok) {
    const attempt = await tryYtDlpCandidate(androidRun.entry, 'yt-dlp:android', signal, expectedDurationSeconds);
    if (attempt.ok || attempt.reason === 'aborted') return attempt;
    lastFailure = attempt;
  }

  const plainRun = await runYtDlp([
    ...baseArgs, '-f', YT_DLP_AUDIO_FORMAT, '-g', query
  ], { timeoutMs: 30000, signal });

  if (plainRun.reason === 'aborted') {
    return { ok: false, reason: 'aborted', stderr: plainRun.stderr };
  }

  if (plainRun.ok) {
    const url = plainRun.stdout
      .split(/\r?\n/)
      .map(line => line.trim())
      .find(line => /^https?:\/\//.test(line) && !line.toLowerCase().includes('.m3u8'));
    if (url) {
      const readiness = await waitForStreamReady(url, { signal });
      if (readiness.aborted) return { ok: false, reason: 'aborted' };
      if (readiness.ok) {
        return {
          ok: true,
          resolved: { audioUrl: url, provider: 'yt-dlp', title: null, durationSeconds: null, matchedTitle: query }
        };
      }
      lastFailure = { reason: readiness.reason };
    }
  }

  return { ok: false, reason: lastFailure?.reason || plainRun.reason || 'yt-dlp-no-result', stderr: plainRun.stderr || defaultRun.stderr };
}

// Resolves a full-length stream through the locally installed yt-dlp. When the
// caller already knows the video (a search result, a yt-dlp playlist import) it
// is fetched directly: re-running a fuzzy title search could easily return a
// different upload. Otherwise each query is tried as JSON first, then with
// `-g`, and the cleaned "Audio" search is tried before giving up.
async function resolveViaYtDlp(wanted, signal) {
  if (!resolveYtDlpCommand()) return { ok: false, reason: 'yt-dlp-not-installed', attempts: [] };
  if (signal?.aborted) return { ok: false, reason: 'aborted', attempts: [] };

  const directUrl = String(wanted?.sourcePageUrl || '').trim();
  const queries = directUrl ? [directUrl] : buildSearchQueries(wanted);
  const expectedDurationSeconds = Number(wanted?.durationSeconds) || 0;
  const attempts = [];
  let lastFailure = null;

  for (const query of queries) {
    const result = await runYtDlpQuery(query, signal, { expectedDurationSeconds });
    if (result.reason === 'aborted') return { ok: false, reason: 'aborted', attempts };
    if (result.ok) {
      return { ok: true, resolved: { ...result.resolved, query }, attempts };
    }
    attempts.push(`yt-dlp:${query}:${result.reason}`);
    lastFailure = result;
  }

  return {
    ok: false,
    reason: 'yt-dlp-no-result',
    attempts,
    stderr: lastFailure?.stderr || ''
  };
}

async function discoverInvidiousInstances() {
  if (discoveredInstances && Date.now() - discoveredInstances.at < INSTANCE_DISCOVERY_TTL_MS) {
    return discoveredInstances.list;
  }

  let list;
  try {
    const fetched = await fetchJson('https://api.invidious.io/instances.json?sort_by=health');
    list = fetched
      .filter(([, details]) => details?.api && details?.type === 'https')
      .map(([host]) => (/^https?:\/\//.test(host) ? host : `https://${host}`).replace(/\/+$/, ''))
      .slice(0, 5);
  } catch {
    list = [];
  }

  discoveredInstances = { at: Date.now(), list };
  return list;
}

async function resolveViaInvidiousInstance(base, wanted) {
  const query = encodeURIComponent(`${wanted.title} ${wanted.artist}`.trim());
  const results = await fetchJson(`${base}/api/v1/search?q=${query}&type=video`);

  const ranked = (Array.isArray(results) ? results : [])
    .map(video => ({
      video,
      score: scoreCandidate(video.title, video.lengthSeconds, wanted)
    }))
    .filter(entry => entry.score > 0.5)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_CANDIDATES);

  if (ranked.length === 0) return null;

  const settled = await Promise.allSettled(
    ranked.map(({ video }) => fetchJson(`${base}/api/v1/videos/${encodeURIComponent(video.videoId)}`))
  );

  for (let i = 0; i < settled.length; i++) {
    const outcome = settled[i];
    if (outcome.status === 'rejected') {
      console.warn(`[StreamResolver] ${base} video fetch failed for ${ranked[i].video.videoId}:`, outcome.reason?.message);
      continue;
    }

    const details = outcome.value;
    const formats = (details.adaptiveFormats || []).filter(format => String(format.type || '').startsWith('audio'));
    const best = formats.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
    if (best?.url && !isPreviewLength(details.lengthSeconds, wanted.durationSeconds)) {
      return {
        audioUrl: best.url,
        provider: `invidious:${base.replace(/^https?:\/\//, '')}`,
        title: details.title,
        durationSeconds: details.lengthSeconds || null,
        matchedTitle: ranked[i].video.title
      };
    }
  }

  return null;
}

function pipedVideoId(itemUrl) {
  const raw = String(itemUrl || '');
  const query = raw.match(/[?&]v=([A-Za-z0-9_-]+)/);
  if (query) return query[1];
  return raw.split('/').filter(Boolean).pop() || null;
}

async function resolveViaPipedInstance(base, wanted) {
  const query = encodeURIComponent(`${wanted.title} ${wanted.artist}`.trim());
  const results = await fetchJson(`${base}/search?q=${query}&filter=all`);

  const items = (results.items || [])
    .filter(item => item.url)
    .map(item => ({ item, id: pipedVideoId(item.url), score: scoreCandidate(item.title, item.duration, wanted) }))
    .filter(entry => entry.id && entry.score > 0.5)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_CANDIDATES);

  if (items.length === 0) return null;

  const settled = await Promise.allSettled(
    items.map(({ id }) => fetchJson(`${base}/streams/${encodeURIComponent(id)}`))
  );

  for (let i = 0; i < settled.length; i++) {
    const outcome = settled[i];
    if (outcome.status === 'rejected') {
      console.warn(`[StreamResolver] ${base} streams fetch failed for ${items[i].id}:`, outcome.reason?.message);
      continue;
    }

    const streams = outcome.value;
    const audioStreams = (streams.audioStreams || []).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
    const playable = !isPreviewLength(streams.duration, wanted.durationSeconds);
    if (audioStreams[0]?.url && playable) {
      return {
        audioUrl: audioStreams[0].url,
        provider: `piped:${base.replace(/^https?:\/\//, '')}`,
        title: streams.title,
        durationSeconds: streams.duration || null,
        matchedTitle: items[i].item.title
      };
    }
    if (streams.hls && playable) {
      return {
        audioUrl: streams.hls,
        provider: `piped:hls:${base.replace(/^https?:\/\//, '')}`,
        title: streams.title,
        durationSeconds: streams.duration || null,
        matchedTitle: items[i].item.title,
        hlsOnly: true
      };
    }
  }

  return null;
}

async function runInvidiousChain(wanted, attempts) {
  const instances = dedupe([
    ...envList('SIDDTIFY_INVIDIOUS_INSTANCES'),
    ...DEFAULT_INVIDIOUS,
    ...(await discoverInvidiousInstances())
  ]).slice(0, MAX_INSTANCES_PER_PROVIDER);

  return raceInstances(instances, 'invidious', attempts, (base) => resolveViaInvidiousInstance(base, wanted));
}

async function runPipedChain(wanted, attempts) {
  const instances = dedupe([...envList('SIDDTIFY_PIPED_INSTANCES'), ...DEFAULT_PIPED]).slice(0, MAX_INSTANCES_PER_PROVIDER);

  return raceInstances(instances, 'piped', attempts, (base) => resolveViaPipedInstance(base, wanted));
}

async function resolveFullAudio(track, { signal } = {}) {
  const wanted = {
    title: track?.title || '',
    artist: track?.artist || '',
    durationSeconds: Number(track?.duration) || 0,
    sourcePageUrl: track?.sourcePageUrl || ''
  };

  if (!wanted.title) {
    return { success: false, reason: 'missing-title' };
  }
  if (signal?.aborted) {
    return { success: false, reason: 'aborted' };
  }

  const attempts = [];

  const ytdlp = await resolveViaYtDlp(wanted, signal);
  if (signal?.aborted) {
    return { success: false, reason: 'aborted' };
  }
  if (ytdlp.ok && ytdlp.resolved) {
    return { success: true, data: ytdlp.resolved, provider: ytdlp.resolved.provider, attempts };
  }
  attempts.push(`yt-dlp:${ytdlp.reason}`, ...(ytdlp.attempts || []));

  // Invidious and Piped run concurrently: first success wins instead of waiting
  // for the slow provider chain to finish first.
  const [invidiousResult, pipedResult] = await Promise.allSettled([
    runInvidiousChain(wanted, attempts),
    runPipedChain(wanted, attempts)
  ]);

  const invidious = invidiousResult.status === 'fulfilled' ? invidiousResult.value : null;
  const piped = pipedResult.status === 'fulfilled' ? pipedResult.value : null;

  const winner = invidious || piped;
  if (winner) {
    return { success: true, data: winner, provider: winner.provider, attempts };
  }

  return { success: false, reason: 'no-provider-match', attempts };
}

function dedupe(list) {
  return [...new Set(list)];
}

module.exports = {
  resolveFullAudio,
  scoreCandidate,
  resolveViaYtDlp,
  sanitizeTitleForSearch,
  buildSearchQueries,
  isPreviewLength,
  pickBestAudioUrl,
  waitForStreamReady,
  raceInstances,
  instanceBlocked,
  recordInstanceFailure,
  recordInstanceSuccess,
  resetInstanceHealth,
  INSTANCE_FAILURE_LIMIT
};

// Run: node electron/streamResolver.js
if (require.main === module) {
  const assert = require('node:assert');
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const runRace = async () => {
    // First success wins, and a broken instance does not stop the ones after it.
    const attempts = [];
    const first = await raceInstances(['a', 'b', 'c'], 'test', attempts, async (base) => {
      if (base === 'a') throw new Error('dead');
      if (base === 'b') return null;
      return { provider: `test:${base}` };
    });
    assert.strictEqual(first.provider, 'test:c', 'a dead instance must not end the chain');
    assert.ok(attempts.some((line) => line.includes('test:a:dead')), 'a failure must be recorded');

    // Every instance broken -> no match, not a hang and not a partial answer.
    const allDead = [];
    assert.strictEqual(await raceInstances(['x', 'y'], 'test', allDead, async () => {
      throw new Error('down');
    }), null, 'an all-dead chain must resolve to null');
    assert.strictEqual(allDead.length, 2);

    // The point of racing rather than walking the list in order: the chain costs
    // the slowest instance, not the sum of all of them.
    const started = Date.now();
    await raceInstances(['p', 'q', 'r'], 'test', [], async () => {
      await wait(120);
      return null;
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 300, `three 120ms instances took ${elapsed}ms; they ran in sequence`);

    // After enough consecutive failures an instance is skipped - but only while
    // it keeps failing, so a recovered instance is used again.
    const flaky = 'flaky-host';
    for (let i = 0; i < INSTANCE_FAILURE_LIMIT; i++) recordInstanceFailure(flaky);
    assert.strictEqual(instanceBlocked(flaky), true, 'a repeatedly failing instance must be sidelined');

    const neverTried = [];
    await raceInstances([flaky, 'healthy-host'], 'test', neverTried, async (base) => {
      if (base === 'healthy-host') return { provider: 'ok' };
      throw new Error('should not have been tried');
    });
    assert.ok(
      neverTried.some((line) => line.includes('skipped, recently failing')),
      'the sideline must be reported rather than silently dropping an instance'
    );

    recordInstanceSuccess('healthy-host');
    resetInstanceHealth();
    assert.strictEqual(instanceBlocked(flaky), false, 'health must be clearable for a fresh session');
  };

  runRace().then(async () => {
    assert.strictEqual(isPreviewLength(30), true, 'iTunes preview must be rejected');
    assert.strictEqual(isPreviewLength(34.9), true);
    assert.strictEqual(isPreviewLength(35), false);
    assert.strictEqual(isPreviewLength(214), false);
    // Unknown duration is not evidence of a clip; leave it to the player.
    assert.strictEqual(isPreviewLength(0), false);
    assert.strictEqual(isPreviewLength(null), false);
    assert.strictEqual(isPreviewLength(undefined), false);

    assert.deepStrictEqual(
      buildSearchQueries({ title: 'Blinding Lights (Remastered)', artist: 'The Weeknd' }),
      [
        'ytsearch1:Blinding Lights The Weeknd Official Audio',
        'ytsearch1:Blinding Lights The Weeknd Topic',
        'ytsearch1:Blinding Lights (Remastered) The Weeknd',
        'ytsearch1:Blinding Lights The Weeknd Audio'
      ]
    );

    // A prefetch whose track the user did not pick is aborted before it starts.
    // It must not spawn yt-dlp at all.
    const aborted = new AbortController();
    aborted.abort();
    const abortedResolve = await resolveViaYtDlp(
      { title: 'Blinding Lights', artist: 'The Weeknd', durationSeconds: 263, sourcePageUrl: 'https://www.youtube.com/watch?v=4NRXx6U8ABQ' },
      aborted.signal
    );
    assert.strictEqual(abortedResolve.ok, false);
    assert.strictEqual(abortedResolve.reason, 'aborted');

    // pickBestAudioUrl rejects mhtml storyboards and HLS manifests, preferring direct audio-only.
    assert.strictEqual(
      pickBestAudioUrl({
        formats: [
          { url: 'https://i.ytimg.com/sb/s.mhtml', ext: 'mhtml', protocol: 'mhtml', acodec: 'none', abr: 999 },
          { url: 'https://manifest.googlevideo.com/index.m3u8', ext: 'mp4', protocol: 'm3u8_native', acodec: 'mp4a.40.2', vcodec: 'none', abr: 256 },
          { url: 'https://rr1.googlevideo.com/v?itag=18', ext: 'mp4', protocol: 'https', acodec: 'mp4a.40.2', vcodec: 'avc1.42001E', tbr: 500 },
          { url: 'https://rr1.googlevideo.com/v?itag=251', ext: 'webm', protocol: 'https', acodec: 'opus', vcodec: 'none', abr: 130 }
        ]
      }),
      'https://rr1.googlevideo.com/v?itag=251'
    );

    // waitForStreamReady recovers when a stream flips from 403 (ad gate) to 206.
    {
      let calls = 0;
      const ready = await waitForStreamReady('https://rr1.googlevideo.com/test', {
        delaysMs: [10, 10],
        probeFn: async () => {
          calls += 1;
          return calls < 3 ? { status: 403, contentType: 'text/plain' } : { status: 206, contentType: 'audio/webm' };
        }
      });
      assert.strictEqual(ready.ok, true);
      assert.strictEqual(calls, 3);
    }

    // Persistent 403 returns false after exhausting backoff.
    {
      const stuck = await waitForStreamReady('https://rr1.googlevideo.com/stuck', {
        delaysMs: [5, 5],
        probeFn: async () => ({ status: 403, contentType: 'text/plain' })
      });
      assert.strictEqual(stuck.ok, false);
    }

    // Aborting during backoff exits promptly.
    {
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(), 15);
      const t0 = Date.now();
      const abortedWait = await waitForStreamReady('https://rr1.googlevideo.com/abort', {
        signal: ctrl.signal,
        delaysMs: [500, 500],
        probeFn: async () => ({ status: 403, contentType: 'text/plain' })
      });
      assert.strictEqual(abortedWait.ok, false);
      assert.strictEqual(abortedWait.aborted, true);
      assert.ok(Date.now() - t0 < 250, 'waitForStreamReady must abort immediately');
    }

    console.log('streamResolver ok');
  }).catch((error) => {
    console.error('streamResolver FAILED:', error.message);
    process.exitCode = 1;
  });
}
