import { isEphemeralStreamUrl, isExpiredStreamUrl, sanitizeTrackForStorage } from './streamUrl.js';

// Resolved stream URLs are short-lived CDN links, so the cache is bounded and
// expires: a stale entry must fall back to a fresh lookup rather than fail.
const RESOLVED_STREAM_TTL_MS = 30 * 60 * 1000;
const RESOLVED_STREAM_CACHE_LIMIT = 24;
// Let the current track settle before spending a resolver round trip on the
// next one, so skipping does not stack several lookups behind each other.
const PREFETCH_DELAY_MS = 250;
const PLAYBACK_STALL_MS = 12000;
const STABLE_PLAYBACK_SECONDS = 3;
// A stream gets two attempts: whatever URL we already had, then one fresh
// resolution. After that the track is given up on rather than retried forever.
const MAX_LOAD_ATTEMPTS = 2;
// How long a pointer has to rest on a track before it is treated as a real
// intent to play it. Hovering across a list brushes over a dozen rows in a
// second and none of that is intent; resting on one usually is.
const HINT_DELAY_MS = 400;
// How many tracks ahead of the one playing get their stream resolved early.
// Resolving is the slow part of a track change, not decoding.
const PREFETCH_DEPTH = 2;
// Failed tracks are remembered so they are not retried forever, but that list
// has no natural end: a long session that skips through unplayable tracks would
// otherwise keep one more entry per track, forever.
const MAX_TRACKED_FAILURES = 50;
// Stop auto-skipping after a short streak of failures rather than chewing
// through a 100-song playlist when the network or provider is unreachable.
const MAX_CONSECUTIVE_FAILURES = 3;
// iTunes previews are 30s. A resolved "full audio" stream shorter than this is
// a clip, so the player re-resolves instead of playing it as the whole song.
const PREVIEW_MAX_SECONDS = 35;

// Streams are resolved per track, so identity comes from the track id and only
// falls back to metadata when a caller supplies an id-less track.
function trackKey(track) {
  if (track?.id) return `id:${track.id}`;
  return `meta:${String(track?.title || '').trim().toLowerCase()}|${String(track?.artist || '').trim().toLowerCase()}`;
}

const SETTINGS_KEY = 'siddtify:player-settings';
const PLAYBACK_STATE_KEY = 'siddtify:playback-state';
const MAX_PERSISTED_QUEUE = 200;
const MAX_PERSISTED_UP_NEXT = 100;
const TIMEUPDATE_SAVE_INTERVAL_MS = 5000;

function loadSettings() {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(SETTINGS_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function saveSettings(settings) {
  try {
    if (typeof localStorage === 'undefined') return;
    const current = loadSettings();
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...current, ...settings }));
  } catch {}
}

function sanitizeTrackList(tracks, limit) {
  if (!Array.isArray(tracks)) return [];
  return tracks
    .filter((item) => item && typeof item === 'object')
    .slice(0, limit)
    .map(sanitizeTrackForStorage);
}

function sliceQueueForPersistence(queue, currentIndex) {
  const valid = Array.isArray(queue)
    ? queue.filter((item) => item && typeof item === 'object')
    : [];
  if (valid.length === 0) return { queue: [], currentIndex: 0 };

  const clampedIndex = Number.isInteger(currentIndex)
    ? Math.max(0, Math.min(currentIndex, valid.length - 1))
    : 0;

  if (valid.length <= MAX_PERSISTED_QUEUE) {
    return {
      queue: valid.map(sanitizeTrackForStorage),
      currentIndex: clampedIndex
    };
  }

  let start = Math.max(0, clampedIndex - Math.floor(MAX_PERSISTED_QUEUE / 2));
  if (start + MAX_PERSISTED_QUEUE > valid.length) {
    start = Math.max(0, valid.length - MAX_PERSISTED_QUEUE);
  }
  return {
    queue: valid.slice(start, start + MAX_PERSISTED_QUEUE).map(sanitizeTrackForStorage),
    currentIndex: clampedIndex - start
  };
}

function normalizePersistedState(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const currentTrack = raw.currentTrack && typeof raw.currentTrack === 'object'
    ? sanitizeTrackForStorage(raw.currentTrack)
    : null;
  const { queue, currentIndex } = sliceQueueForPersistence(raw.queue, raw.currentIndex);
  const upNext = sanitizeTrackList(raw.upNext, MAX_PERSISTED_UP_NEXT);

  if (!currentTrack && queue.length === 0 && upNext.length === 0) {
    return null;
  }

  const rawTime = Number(raw.currentTime);
  const currentTime = Number.isFinite(rawTime) && rawTime > 0 ? rawTime : 0;
  const rawDuration = Number(raw.duration);
  const duration = Number.isFinite(rawDuration) && rawDuration > 0
    ? rawDuration
    : (Number(currentTrack?.duration) || 0);
  const rawUpdatedAt = Number(raw.updatedAt);
  const updatedAt = Number.isFinite(rawUpdatedAt) && rawUpdatedAt > 0 ? rawUpdatedAt : 0;

  return {
    currentTrack,
    queue,
    upNext,
    currentIndex,
    currentTime,
    duration,
    updatedAt
  };
}

function readLocalPlaybackState() {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const raw = window.localStorage.getItem(PLAYBACK_STATE_KEY);
    if (!raw) return null;
    return normalizePersistedState(JSON.parse(raw));
  } catch {
    return null;
  }
}

function writeLocalPlaybackState(snapshot) {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(PLAYBACK_STATE_KEY, JSON.stringify(snapshot));
  } catch {}
}

// A shuffled copy of a list of indices. Fisher-Yates, so every order is
// equally likely.
function shuffled(indices) {
  const list = [...indices];
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

export class AudioPlayerService {
  constructor() {
    const saved = loadSettings();
    this.audio = null;
    this.currentTrack = null;
    this.queue = [];
    // Tracks added from a row's context menu. They play before the queue, in
    // the order they were added, and are not part of `queue` itself.
    this.upNext = [];
    this.currentIndex = 0;
    this.isPlaying = false;
    this.volume = typeof saved.volume === 'number' ? Math.max(0, Math.min(1, saved.volume)) : 0.75;
    // The last audible level, so muting and unmuting return to where the user
    // left the slider rather than to a hard-coded default.
    this.lastAudibleVolume = typeof saved.lastAudibleVolume === 'number' ? Math.max(0.01, saved.lastAudibleVolume) : Math.max(0.75, this.volume);
    this.shuffle = Boolean(saved.shuffle);
    this.repeat = ['off', 'one', 'all'].includes(saved.repeat) ? saved.repeat : 'off';
    this.streamResolver = null;
    this.resolveTimeoutMs = 45000;
    // Local copies, as track id -> audio URL. Empty until the offline library
    // is read, so nothing is treated as downloaded before that has happened.
    this.offlineTracks = new Map();
    this.resolvedStreams = new Map();
    this.resolutionInflight = new Map();
    this.prefetchTimer = null;
    this.prefetchPendingGen = null;
    this.playRetryTimer = null;
    this.playbackWatch = null;
    this.loadedTrackKey = null;
    this.loadFailures = new Map();
    this.consecutiveFailures = 0;
    this.listeners = new Set();
    this.shuffledIndices = [];
    // The queue indices already played in this cycle. Kept in both modes: a
    // shuffle turned on halfway through a queue has to know which songs have
    // already had their turn, and the cycle is only over once every track has
    // had one.
    this.shuffleVisited = new Set();
    this.loadGeneration = 0;
    this.wantsPlay = false;
    this.isResolving = false;
    this.pendingRestoreTime = null;
    this.pendingRestoreTrackKey = null;
    this.restoredDuration = 0;
    this.playbackStateUpdatedAt = 0;
    this.hasUserInteracted = false;
    this.lastTimeSaveAt = 0;
    this.initAudio();
    this.initPersistenceListeners();
    const localSnapshot = readLocalPlaybackState();
    if (localSnapshot) {
      this.applyRestoredSnapshot(localSnapshot);
    }
  }

  initPersistenceListeners() {
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pagehide', () => {
        if (this.currentTrack || this.queue.length > 0 || this.upNext.length > 0) {
          this.persistPlaybackState({ immediate: true });
        }
      });
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') this.checkPlayback();
        if (document.visibilityState === 'hidden' && (this.currentTrack || this.queue.length > 0 || this.upNext.length > 0)) {
          this.persistPlaybackState({ immediate: true });
        }
      });
    }
  }

  applyRestoredSnapshot(snapshot) {
    this.currentTrack = snapshot.currentTrack;
    this.loadedTrackKey = null;
    this.queue = [...snapshot.queue];
    this.upNext = [...snapshot.upNext];
    this.currentIndex = snapshot.currentIndex;
    this.isPlaying = false;
    this.wantsPlay = false;
    this.isResolving = false;
    this.shuffleVisited = new Set(this.queue.length > 0 ? [this.currentIndex] : []);
    this.generateShuffledIndices();
    this.pendingRestoreTime = snapshot.currentTime > 0 ? snapshot.currentTime : null;
    this.pendingRestoreTrackKey = snapshot.currentTrack && snapshot.currentTime > 0
      ? trackKey(snapshot.currentTrack)
      : null;
    this.restoredDuration = snapshot.duration > 0
      ? snapshot.duration
      : (Number(snapshot.currentTrack?.duration) || 0);
    this.playbackStateUpdatedAt = snapshot.updatedAt || 0;
  }

  hasLoadedCurrentTrack() {
    return Boolean(
      this.audio?.getAttribute?.('src')
      && this.currentTrack
      && this.loadedTrackKey === trackKey(this.currentTrack)
    );
  }

  clearPendingRestore() {
    this.pendingRestoreTime = null;
    this.pendingRestoreTrackKey = null;
  }

  buildPlaybackSnapshot() {
    const { queue, currentIndex } = sliceQueueForPersistence(this.queue, this.currentIndex);
    const upNext = sanitizeTrackList(this.upNext, MAX_PERSISTED_UP_NEXT);
    const currentTrack = this.currentTrack ? sanitizeTrackForStorage(this.currentTrack) : null;
    const rawTime = Number(this.getCurrentTime());
    const currentTime = Number.isFinite(rawTime) && rawTime > 0 ? rawTime : 0;
    const rawDuration = Number(this.getEffectiveDuration());
    const duration = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : 0;

    return {
      currentTrack,
      queue,
      upNext,
      currentIndex,
      currentTime,
      duration,
      updatedAt: Date.now()
    };
  }

  persistPlaybackState({ immediate = true } = {}) {
    const now = Date.now();
    if (!immediate && now - this.lastTimeSaveAt < TIMEUPDATE_SAVE_INTERVAL_MS) {
      return;
    }
    this.lastTimeSaveAt = now;
    const snapshot = this.buildPlaybackSnapshot();
    this.playbackStateUpdatedAt = snapshot.updatedAt;
    writeLocalPlaybackState(snapshot);

    const saver = typeof window !== 'undefined' ? window.siddtifyApi?.playbackState?.save : null;
    if (typeof saver === 'function') {
      Promise.resolve(saver(snapshot)).catch((error) => {
        console.warn('[AudioPlayer] Failed to persist playback state:', error);
      });
    }
  }

  async hydratePersistedState() {
    if (this.hasUserInteracted || this.isPlaying || this.wantsPlay) return false;
    const loader = typeof window !== 'undefined' ? window.siddtifyApi?.playbackState?.load : null;
    if (typeof loader !== 'function') return false;

    try {
      const result = await loader();
      if (this.hasUserInteracted || this.isPlaying || this.wantsPlay) return false;
      if (!result || result.status !== 'loaded' || !result.state) return false;

      const snapshot = normalizePersistedState(result.state);
      if (!snapshot) return false;

      const hasLocal = Boolean(this.currentTrack || this.queue.length > 0 || this.upNext.length > 0);
      if (hasLocal && this.playbackStateUpdatedAt >= snapshot.updatedAt) {
        return false;
      }

      this.applyRestoredSnapshot(snapshot);
      writeLocalPlaybackState(snapshot);
      this.notify('restore', this.getState());
      return true;
    } catch (error) {
      console.warn('[AudioPlayer] Failed to hydrate persisted playback state:', error);
      return false;
    }
  }

  attachAudioListeners(audio) {
    audio.addEventListener('timeupdate', () => {
      if (this.audio !== audio) return;
      this.observeProgress();
      this.notify('timeupdate');
      this.persistPlaybackState({ immediate: false });
    });
    audio.addEventListener('ended', () => {
      if (this.audio !== audio || this.isResolving || !this.wantsPlay || audio.ended === false) return;
      this.handleEnded();
    });
    audio.addEventListener('play', () => {
      if (this.audio !== audio || this.playbackWatch || !this.wantsPlay) return;
      this.isPlaying = true;
      this.notify('play');
    });
    audio.addEventListener('playing', () => {
      if (this.audio !== audio) return;
      if (this.playbackWatch) {
        if (!audio.paused) this.setBuffering(false);
        return;
      }
      if (this.currentTrack) this.clearFailures(this.currentTrack);
      this.consecutiveFailures = 0;
    });
    for (const event of ['waiting', 'stalled']) {
      audio.addEventListener(event, () => {
        if (this.audio !== audio || !this.playbackWatch) return;
        // A stalled download can still have plenty of buffered audio.
        if (event === 'waiting' || audio.readyState < 3) this.setBuffering(true);
      });
    }
    audio.addEventListener('pause', () => {
      if (this.audio !== audio) return;
      if (this.playbackWatch) {
        // An unexpected WebView pause leaves automatic recovery armed. The
        // in-app Play control can also resume it immediately with one tap.
        if (audio.paused && !audio.ended) {
          this.isPlaying = false;
          this.notify('pause');
        }
        return;
      }
      this.isPlaying = false;
      this.notify('pause');
      this.persistPlaybackState({ immediate: true });
    });
    audio.addEventListener('loadedmetadata', () => {
      if (this.audio !== audio) return;
      // Backstop for a "full" stream that turns out to be a 30s clip - the
      // resolver cannot catch it when the provider reported no duration. One
      // retry, then give up on the track rather than loop.
      const seconds = audio.duration;
      const expectedDur = Number(this.currentTrack?.metadataDuration);
      const isKnownShort = Number.isFinite(expectedDur) && expectedDur > 0 && expectedDur < PREVIEW_MAX_SECONDS;
      if (!this.currentTrack?.offline && this.currentTrack?.fullLength && !isKnownShort && Number.isFinite(seconds) && seconds > 0 && seconds < PREVIEW_MAX_SECONDS && this.canRetry(this.currentTrack)) {
        this.retryAndResume(this.currentTrack, { fromError: true });
        return;
      }
      if (this.pendingRestoreTime !== null) {
        const target = this.pendingRestoreTime;
        const matchesTrack = !this.pendingRestoreTrackKey
          || (this.currentTrack && trackKey(this.currentTrack) === this.pendingRestoreTrackKey);
        this.clearPendingRestore();
        if (matchesTrack && Number.isFinite(seconds) && seconds > 0) {
          const clamped = seconds > 1 ? Math.max(0, Math.min(target, seconds - 1)) : 0;
          audio.currentTime = clamped;
          this.resetProgress(clamped);
        }
      }
      this.notify('loadedmetadata');
    });
    audio.addEventListener('durationchange', () => {
      if (this.audio !== audio) return;
      this.notify('durationchange');
    });
    audio.addEventListener('error', () => {
      if (this.audio !== audio) return;
      const erroredSrc = audio.getAttribute('src');
      if (!erroredSrc) return;
      // A resolved URL can still 404, expire or be region blocked. Treat it
      // as a failed attempt so the track is retried instead of leaving the
      // player silently stuck on a dead source.
      if (this.handleMediaError(erroredSrc)) {
        this.notify('error');
      }
    });
  }

  initAudio() {
    if (typeof window !== 'undefined' && typeof Audio === 'function') {
      this.audio = new Audio();
      this.audio.preload = 'auto';
      this.audio.volume = this.volume;
      this.attachAudioListeners(this.audio);
    }
  }

  resetAudioElement() {
    this.loadedTrackKey = null;
    const prev = this.audio;
    if (typeof Audio === 'function') {
      // Detach this.audio first so teardown events from the discarded element are ignored.
      this.audio = null;
      if (prev) {
        try {
          prev.pause();
          prev.removeAttribute('src');
        } catch {
          // Ignore detach errors on mock or uninitialized media elements.
        }
      }
      const next = new Audio();
      next.preload = 'auto';
      next.volume = this.volume;
      this.audio = next;
      this.attachAudioListeners(next);
    } else if (prev) {
      try {
        prev.pause();
        prev.removeAttribute('src');
      } catch {
        // Ignore detach errors on mock or uninitialized media elements.
      }
    }
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notify(event, data) {
    this.listeners.forEach(listener => listener(event, data));
  }

  setQueue(tracks, startIndex = 0) {
    this.hasUserInteracted = true;
    this.consecutiveFailures = 0;
    this.clearPendingRestore();
    this.restoredDuration = 0;
    this.cancelPrefetch();
    // The queue just changed underneath whatever the pointer was over, so a
    // pending hint is now pointing at a track that may not be in the list any
    // more.
    this.cancelHint();
    this.queue = Array.isArray(tracks) ? [...tracks] : [];
    this.currentIndex = startIndex;
    // A new queue is a new cycle: nothing in it has been played yet.
    this.shuffleVisited = new Set();
    this.generateShuffledIndices();
    return this.loadCurrentTrack();
  }

  setStreamResolver(resolver) {
    this.streamResolver = typeof resolver === 'function' ? resolver : null;
  }

  /**
   * The local copies the app has on disk, as a track id -> audio URL map.
   *
   * A plain map rather than a lookup callback: the renderer already holds the
   * offline index for the download badge, and this only has to answer "is this
   * id downloaded" in the hot path.
   */
  setOfflineTracks(entries) {
    this.offlineTracks = new Map(
      (Array.isArray(entries) ? entries : [])
        .filter((entry) => entry?.id && typeof entry.url === 'string')
        .map((entry) => [entry.id, entry.url])
    );
  }

  /**
   * Plays the downloaded file when there is one.
   *
   * Checked before needsFullAudio, so it beats both a 30-second Spotify preview
   * and the online stream lookup: with a copy on disk the track plays with no
   * network at all, which is the whole point of the feature.
   */
  loadFromOffline(track) {
    const url = this.offlineTracks.get(track?.id);
    if (!url) return false;

    try {
      this.audio.pause();
    } catch {
      // Ignore pause errors on mock or uninitialized media elements.
    }

    const offline = { ...track, audioUrl: url, fullLength: true, previewOnly: false, offline: true };
    this.isResolving = false;
    this.currentTrack = offline;
    this.loadedTrackKey = trackKey(offline);
    this.audio.src = url;
    this.audio.load();
    this.notify('trackchange', offline);
    this.persistPlaybackState({ immediate: true });
    return true;
  }

  needsFullAudio(track) {
    if (!track?.audioUrl) return true;
    if (isExpiredStreamUrl(track.audioUrl)) return true;
    if (isEphemeralStreamUrl(track.audioUrl) && track.fullLength !== true) return true;
    if (track.fullLength === true) return false;
    if (track.requiresFullAudio === true) return true;
    return track.previewOnly === true;
  }

  getCachedResolution(track) {
    const key = trackKey(track);
    const entry = this.resolvedStreams.get(key);
    if (!entry) return null;
    if (Date.now() - entry.at > RESOLVED_STREAM_TTL_MS) {
      this.resolvedStreams.delete(key);
      return null;
    }
    return entry;
  }

  rememberResolution(track, data) {
    const key = trackKey(track);
    const upgraded = {
      ...track,
      audioUrl: data.audioUrl,
      fullLength: true,
      previewOnly: false,
      resolvedProvider: data.provider,
      matchedTitle: data.matchedTitle,
      sourcePageUrl: track.sourcePageUrl || data.sourcePageUrl || undefined,
      metadataDuration: data.metadataDuration || track.metadataDuration || track.duration,
      resolvedDuration: data.resolvedDuration || track.duration,
      duration: data.resolvedDuration || track.duration
    };
    // Re-insert so Map insertion order doubles as recency for the LRU trim.
    this.resolvedStreams.delete(key);
    this.resolvedStreams.set(key, { at: Date.now(), data, track: upgraded });
    while (this.resolvedStreams.size > RESOLVED_STREAM_CACHE_LIMIT) {
      const oldest = this.resolvedStreams.keys().next().value;
      this.resolvedStreams.delete(oldest);
    }
    return upgraded;
  }

  async resolveWithTimeout(track, { forceRefresh = false, background = false } = {}) {
    const timeoutMs = this.resolveTimeoutMs;
    let timer;

    const timeout = new Promise(resolve => {
      timer = setTimeout(() => resolve({ success: false, reason: 'resolve-timeout' }), timeoutMs);
    });

    try {
      const request = this.streamResolver({ ...track, force: forceRefresh, background });
      return await Promise.race([request, timeout]);
    } catch (error) {
      console.warn('[AudioPlayer] Full audio resolution failed:', error);
      return { success: false, reason: 'resolver-threw' };
    } finally {
      clearTimeout(timer);
    }
  }

  // Single owner of resolver traffic: serves cached results, collapses
  // concurrent requests for the same track into one lookup, and never rejects.
  // forceRefresh skips both, which is what a retry needs: the URL that just
  // failed must not be handed back.
  // Foreground calls never inherit an abortable background lookup, so a
  // touch-start hint or prefetch cannot sabotage a real tap-to-play.
  resolveStream(track, { forceRefresh = false, background = false } = {}) {
    const key = trackKey(track);
    if (!forceRefresh) {
      const cached = this.getCachedResolution(track);
      if (cached) return Promise.resolve(cached);

      const inflight = this.resolutionInflight.get(key);
      if (inflight && (background || !inflight.background)) {
        return inflight.promise;
      }
    }

    const promise = this.resolveWithTimeout(track, { forceRefresh, background })
      .then(resolved => {
        if (resolved?.success && resolved.data?.audioUrl) {
          return {
            reason: null,
            data: resolved.data,
            track: this.rememberResolution(track, resolved.data)
          };
        }
        return { reason: resolved?.reason || 'no-provider-match', data: null, track: null };
      })
      .finally(() => {
        if (this.resolutionInflight.get(key)?.promise === promise) {
          this.resolutionInflight.delete(key);
        }
      });

    this.resolutionInflight.set(key, { promise, background });
    return promise;
  }

  canRetry(track) {
    return (this.loadFailures.get(trackKey(track)) || 0) < MAX_LOAD_ATTEMPTS;
  }

  recordFailure(track) {
    const key = trackKey(track);
    const attempts = (this.loadFailures.get(key) || 0) + 1;
    // Re-insert so insertion order doubles as recency for the trim below.
    this.loadFailures.delete(key);
    this.loadFailures.set(key, attempts);
    while (this.loadFailures.size > MAX_TRACKED_FAILURES) {
      const oldest = this.loadFailures.keys().next().value;
      this.loadFailures.delete(oldest);
    }
    return attempts;
  }

  clearFailures(track) {
    this.loadFailures.delete(trackKey(track));
  }

  /**
   * A second attempt with a freshly resolved stream. loadCurrentTrack owns the
   * give-up decision, so this only decides whether a retry is still allowed and
   * then triggers it; calling giveUpOn here as well would skip twice.
   * Resolves to the playable track, or to null once the track is given up on.
   */
  retryTrack(track, { fromError = false, reload = false } = {}) {
    if (!this.canRetry(track)) {
      this.giveUpOn(track, fromError ? 'playback-failed' : 'no-full-length-source');
      return Promise.resolve(null);
    }

    this.recordFailure(track);
    this.notify('resolving', { track, isRetry: true });

    return this.loadCurrentTrack({ isRetry: true, forceRefresh: !reload });
  }

  // Nothing playable after two attempts: tell the UI, then move on rather than
  // leaving the transport pointing at a track that will never sound.
  giveUpOn(track, reason) {
    if (!track) return;
    this.clearFailures(track);
    this.currentTrack = track;
    console.warn('[AudioPlayer] Giving up on track:', track.title, `(${reason})`);
    this.notify('unplayable', { track, reason });
    this.notify('loadfailed', { track, reason });
    this.advanceAfterFailure();
  }

  // Skipping is only safe while the user still wants playback and something in
  // the queue can still play. Cap the streak so a network/provider outage stops
  // cleanly instead of cascading through every song in a large playlist.
  advanceAfterFailure() {
    if (!this.wantsPlay) {
      this.consecutiveFailures = 0;
      return;
    }
    this.consecutiveFailures++;
    if (this.queue.length === 0) {
      this.pause();
      return;
    }
    const maxStreak = Math.min(this.queue.length, MAX_CONSECUTIVE_FAILURES);
    if (this.consecutiveFailures >= maxStreak) {
      this.consecutiveFailures = 0;
      console.warn('[AudioPlayer] Stopping after consecutive unplayable tracks');
      this.pause();
      this.notify('queueexhausted');
      return;
    }
    this.next({ fromFailure: true });
  }

  cancelPrefetch() {
    if (this.prefetchTimer) clearTimeout(this.prefetchTimer);
    this.prefetchTimer = null;
  }

  cancelHint() {
    if (this.hintTimer) clearTimeout(this.hintTimer);
    this.hintTimer = null;
  }

  /**
   * Resolves a track the pointer is resting on, before it is clicked.
   *
   * This is what removes the wait from the track you are actually about to play.
   * The queue prefetch can only protect tracks two and three ahead: the first
   * track of a session has nothing ahead of it, so it always paid the whole
   * resolve. A pointer resting on a row is the one signal available earlier
   * than the click.
   *
   * Resolving only: the audio element is untouched, so nothing is heard and the
   * queue is unaffected. A track that resolves is simply already in the cache
   * when the click arrives.
   */
  hintTrack(track, { delayMs = HINT_DELAY_MS } = {}) {
    if (!track || !this.streamResolver || this.offlineTracks.has(track.id) || !this.needsFullAudio(track)) return;
    if (this.getCachedResolution(track)) return;

    // Only the last hint counts. Moving down a list would otherwise queue a
    // resolve for every row it passed.
    if (this.hintTimer) clearTimeout(this.hintTimer);

    const runHint = () => {
      this.hintTimer = null;
      // Whatever is already being resolved has the resolver slot; adding a
      // second one here is what the one-in-flight rule exists to prevent.
      if (this.resolutionInflight.size > 0) return;
      this.resolveStream(track, { background: true }).catch(error => {
        console.warn('[AudioPlayer] Hint failed for:', track.title, error);
      });
    };

    if (delayMs <= 0) {
      runHint();
      return;
    }

    this.hintTimer = setTimeout(runHint, delayMs);
  }

  cancelPlayRetry() {
    if (this.playRetryTimer) clearTimeout(this.playRetryTimer);
    this.playRetryTimer = null;
  }

  // WebView can accept play() without ever starting its media clock. The
  // foreground service also calls checkPlayback when JS timers get delayed.
  startPlaybackWatch() {
    if (typeof window === 'undefined' || !window.SiddtifyAndroidMedia) return;
    this.stopPlaybackWatch();
    const position = this.audio.currentTime;
    this.playbackWatch = {
      position,
      startPosition: position,
      lastProgress: Date.now(),
      timer: setTimeout(() => this.checkPlayback(), PLAYBACK_STALL_MS)
    };
    this.isPlaying = false;
    this.notify('buffering');
  }

  stopPlaybackWatch() {
    if (this.playbackWatch) clearTimeout(this.playbackWatch.timer);
    this.playbackWatch = null;
  }

  setBuffering(buffering) {
    const playing = !buffering;
    if (this.isPlaying === playing) return;
    this.isPlaying = playing;
    this.notify(buffering ? 'buffering' : 'play');
  }

  resetProgress(position) {
    const watch = this.playbackWatch;
    if (!watch) return;
    watch.startPosition = position;
    watch.position = position;
    watch.lastProgress = Date.now();
  }

  observeProgress() {
    const watch = this.playbackWatch;
    if (!watch || this.audio.paused || this.audio.seeking) return;
    const position = this.audio.currentTime;
    if (position === watch.position) return;
    watch.position = position;
    watch.lastProgress = Date.now();
    this.setBuffering(false);
    // Some WebViews emit playing even on a source that immediately stalls.
    if (position - watch.startPosition >= STABLE_PLAYBACK_SECONDS) {
      this.clearFailures(this.currentTrack);
      this.consecutiveFailures = 0;
    }
  }

  checkPlayback() {
    const watch = this.playbackWatch;
    if (!watch || !this.wantsPlay || this.isResolving || !this.hasLoadedCurrentTrack()) return;
    if (this.audio.ended) {
      this.handleEnded();
      return;
    }
    this.observeProgress();
    const remaining = PLAYBACK_STALL_MS - (Date.now() - watch.lastProgress);
    if (remaining > 0) {
      clearTimeout(watch.timer);
      watch.timer = setTimeout(() => this.checkPlayback(), remaining);
      return;
    }
    if (!this.canRecoverPlayback()) return;
    this.logInterruption('no-progress');
    this.handleMediaError(this.currentTrack.audioUrl, { stalled: true });
  }

  canRecoverPlayback() {
    const bridge = window.SiddtifyAndroidMedia;
    if (bridge?.canRecoverPlayback && !bridge.canRecoverPlayback(Boolean(this.audio.paused))) {
      this.logInterruption('audio-interruption');
      this.pause();
      return false;
    }
    return true;
  }

  logInterruption(reason) {
    console.warn('[AudioPlayer] ' + JSON.stringify({
      reason, generation: this.loadGeneration, index: this.currentIndex,
      position: this.getCurrentTime(), paused: this.audio.paused,
      readyState: this.audio.readyState, networkState: this.audio.networkState,
      hidden: typeof document !== 'undefined' && document.hidden,
      retries: this.loadFailures.get(trackKey(this.currentTrack)) || 0
    }));
  }

  schedulePrefetch() {
    this.cancelPrefetch();
    if (!this.streamResolver || (this.queue.length < 2 && this.upNext.length === 0)) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      const gen = this.loadGeneration;
      Promise.resolve().then(() => {
        if (gen === this.loadGeneration) this.prefetchUpcoming();
      });
      return;
    }
    this.prefetchTimer = setTimeout(() => {
      this.prefetchTimer = null;
      this.prefetchUpcoming();
    }, PREFETCH_DELAY_MS);
  }

  // Resolves the upcoming tracks while the current one plays so a skip or a
  // natural end starts immediately instead of waiting on the resolver.
  //
  // Up Next tracks are prioritized ahead of the main queue, and up to
  // PREFETCH_DEPTH tracks are chained sequentially (strictly one lookup in
  // flight at a time). When upNext has only 1 track left, the next playlist
  // track is also included so draining upNext into queue is instant.
  prefetchUpcoming() {
    if (!this.streamResolver) return;
    const upcoming = [];
    const seenKeys = new Set();
    const currentKey = this.currentTrack ? trackKey(this.currentTrack) : null;
    if (currentKey) seenKeys.add(currentKey);

    const consider = (candidate) => {
      if (!candidate || upcoming.length >= PREFETCH_DEPTH) return;
      const key = trackKey(candidate);
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      if (this.offlineTracks.has(candidate.id)) return;
      if (!this.needsFullAudio(candidate)) return;
      if (this.getCachedResolution(candidate)) return;
      upcoming.push(candidate);
    };

    for (const track of this.upNext) {
      consider(track);
      if (upcoming.length >= PREFETCH_DEPTH) break;
    }

    let index = this.currentIndex;
    for (let step = 0; step < PREFETCH_DEPTH && upcoming.length < PREFETCH_DEPTH; step++) {
      index = this.advanceIndex(index, 1);
      if (index === null || index === this.currentIndex) break;
      consider(this.queue[index]);
    }

    if (upcoming.length === 0) return;

    const gen = this.loadGeneration;
    const waitForInflightAndRetry = () => {
      if (this.prefetchPendingGen === gen || this.resolutionInflight.size === 0) return;
      this.prefetchPendingGen = gen;
      const inflightPromises = [...this.resolutionInflight.values()].map((entry) => entry.promise);
      Promise.allSettled(inflightPromises).finally(() => {
        if (this.prefetchPendingGen === gen) {
          this.prefetchPendingGen = null;
        }
        if (gen === this.loadGeneration) {
          this.prefetchUpcoming();
        }
      });
    };

    const runNext = (idx) => {
      if (idx >= upcoming.length || gen !== this.loadGeneration) return;
      if (this.resolutionInflight.size > 0) {
        waitForInflightAndRetry();
        return;
      }
      const track = upcoming[idx];
      if (this.getCachedResolution(track)) {
        runNext(idx + 1);
        return;
      }
      this.resolveStream(track, { background: true })
        .catch(error => {
          console.warn('[AudioPlayer] Prefetch failed for:', track.title, error);
        })
        .finally(() => {
          if (gen === this.loadGeneration) {
            runNext(idx + 1);
          }
        });
    };

    runNext(0);
  }

  /** The queue position `offset` places from `from`, or null at the end. */
  advanceIndex(from, offset) {
    if (this.queue.length === 0) return null;
    if (this.shuffle && this.shuffledIndices.length > 0) {
      const position = this.shuffledIndices.indexOf(from);
      if (position === -1) return null;
      const next = (position + offset + this.shuffledIndices.length) % this.shuffledIndices.length;
      return this.shuffledIndices[next];
    }
    return (from + offset + this.queue.length) % this.queue.length;
  }

  stopCurrentAudio({ detach = false } = {}) {
    if (!this.audio) return;
    this.audio.pause();
    if (detach && this.audio.getAttribute('src')) {
      this.audio.removeAttribute('src');
      this.audio.load();
      this.loadedTrackKey = null;
    } else if (detach) {
      this.loadedTrackKey = null;
    }
    this.isPlaying = false;
  }

  async loadCurrentTrack({ isRetry = false, forceRefresh = false } = {}) {
    const generation = ++this.loadGeneration;
    this.stopPlaybackWatch();
    this.isResolving = false;
    this.cancelPlayRetry();
    this.cancelPrefetch();
    this.cancelHint();
    const track = this.queue[this.currentIndex];
    if (!track) return null;

    // The track is starting, so it has had its turn in this cycle. Counted
    // here rather than when it ends: a track that is skipped still counts as
    // heard, and that is what the shuffle order is built on.
    this.shuffleVisited.add(this.currentIndex);

    if (!this.audio) return null;

    const requestedKey = trackKey(track);
    const alreadyLoadedPreview = Boolean(
      this.hasLoadedCurrentTrack()
      && this.loadedTrackKey === requestedKey
      && this.currentTrack?.previewOnly === true
    );

    // Ahead of the resolver and of any preview URL: a downloaded copy wins, so
    // the track plays from disk whether or not there is a connection.
    if (!forceRefresh && this.loadFromOffline(track)) {
      this.schedulePrefetch();
      return this.currentTrack;
    }

    const mustResolve = forceRefresh || this.needsFullAudio(track);
    if (!mustResolve || !this.streamResolver) {
      return this.loadTrack(track);
    }

    // Fast path: a prefetch (or an earlier play) already produced the URL, so
    // the skip never waits on the resolver.
    const cached = forceRefresh ? null : this.getCachedResolution(track);
    if (cached) {
      const loaded = this.loadTrack(cached.track);
      this.schedulePrefetch();
      return loaded;
    }

    this.stopCurrentAudio();
    this.isResolving = true;
    this.currentTrack = track;
    this.notify('resolving', { track, isRetry });

    const resolution = await this.resolveStream(track, { forceRefresh });

    if (generation !== this.loadGeneration) return null;
    if (trackKey(this.queue[this.currentIndex]) !== requestedKey) {
      // The queue moved underneath the resolve (restore, play-now) without
      // bumping the generation; this load owns isResolving, so clear it here.
      this.isResolving = false;
      return null;
    }
    this.isResolving = false;

    if (resolution.track) {
      this.loadTrack(resolution.track);
      this.notify('resolved', { track: resolution.track, provider: resolution.data.provider });
      this.schedulePrefetch();
      return resolution.track;
    }

    if (resolution.reason === 'aborted') {
      if (generation !== this.loadGeneration || !this.wantsPlay) return null;
      if (!isRetry && this.canRetry(track)) return this.retryTrack(track);
    }

    // Retry full-audio resolution once before ever degrading to a 30-second
    // fallback preview URL (e.g. Spotify p.scdn.co).
    if (!isRetry && this.wantsPlay && this.canRetry(track)) {
      return this.retryTrack(track);
    }

    const hasFallbackUrl = Boolean(track.audioUrl) && !isEphemeralStreamUrl(track.audioUrl);
    if (!hasFallbackUrl) {
      this.giveUpOn(track, resolution.reason);
      return null;
    }

    if (isRetry && alreadyLoadedPreview) {
      console.warn('[AudioPlayer] Retry found no full-length source for:', track.title);
      this.giveUpOn(track, resolution.reason || 'no-full-length-source');
      return null;
    }

    const previewFallback = track.requiresFullAudio ? { ...track, previewOnly: true } : track;
    this.loadTrack(previewFallback);
    this.schedulePrefetch();
    return previewFallback;
  }

  generateShuffledIndices() {
    this.shuffledIndices = shuffled(this.queue.map((_, i) => i));
  }

  shiftShuffleVisited(insertIndex) {
    this.shuffleVisited = new Set(
      [...this.shuffleVisited].map((value) => (value >= insertIndex ? value + 1 : value))
    );
  }

  /**
   * A track was inserted into the queue: the shuffled order has to follow.
   *
   * The order keeps the plan the listener is halfway through. Re-shuffling the
   * whole queue throws that plan away, and songs that had not had their turn
   * start over - one song plays twice before another plays at all.
   *
   * The new track takes the place right after the one that was playing
   * (`afterIndex`): it was queued to play next.
   */
  insertShuffledIndex(index, afterIndex) {
    // Everything behind the insertion point moves along by one.
    const moved = this.shuffledIndices.map((value) => (value >= index ? value + 1 : value));
    const at = moved.indexOf(afterIndex);
    moved.splice(at === -1 ? moved.length : at + 1, 0, index);
    this.shuffledIndices = moved;
  }

  /**
   * The order a freshly turned-on shuffle should play in.
   *
   * The track that is playing stays first, the songs that have not had their
   * turn follow in random order, and the ones already played go to the end -
   * so switching the shuffle on halfway through a queue does not bring a
   * song back before the listener has heard the rest.
   */
  buildShuffledOrder() {
    const played = [...this.shuffleVisited].filter((index) => index !== this.currentIndex);
    const unplayed = this.queue
      .map((_, index) => index)
      .filter((index) => index !== this.currentIndex && !this.shuffleVisited.has(index));
    return [this.currentIndex, ...shuffled(unplayed), ...played];
  }

  getNextIndex() {
    const index = this.advanceIndex(this.currentIndex, 1);
    return index === null ? this.currentIndex : index;
  }

  getPrevIndex() {
    const index = this.advanceIndex(this.currentIndex, -1);
    return index === null ? this.currentIndex : index;
  }

  loadTrack(track) {
    if (!this.audio || !track) return null;
    if (!track.audioUrl) {
      this.currentTrack = track;
      this.notify('unplayable', { track, reason: 'no-audio-url' });
      return null;
    }

    try {
      this.audio.pause();
    } catch {
      // Ignore pause errors on mock or uninitialized media elements.
    }

    this.isResolving = false;
    this.currentTrack = track;
    this.loadedTrackKey = trackKey(track);
    this.audio.src = track.audioUrl;
    this.audio.load();
    this.notify('trackchange', track);
    this.persistPlaybackState({ immediate: true });
    return track;
  }

  retryAndResume(track, options = {}) {
    const shouldResume = this.wantsPlay;
    return this.retryTrack(track, options).then((resolved) => {
      if (shouldResume && resolved && this.wantsPlay && this.currentTrack === resolved) {
        this.play();
      }
      return resolved;
    });
  }

  // The stream URL resolved but the media element refused it.
  handleMediaError(erroredSrc = null, { stalled = false } = {}) {
    const track = this.currentTrack;
    if (!track || this.isResolving || (erroredSrc && erroredSrc !== track.audioUrl)) {
      return false;
    }
    // A silent stall can recover with the very same URL, just like a manual
    // skip and back. Spend the second retry on a fresh URL if still needed.
    const reload = stalled && (track.offline || !this.loadFailures.has(trackKey(track)));
    if (!reload) this.resolvedStreams.delete(trackKey(track));
    if (this.playbackWatch && this.getCurrentTime() > 0 && this.canRetry(track)) {
      this.pendingRestoreTime = this.getCurrentTime();
      this.pendingRestoreTrackKey = trackKey(track);
    }
    this.stopPlaybackWatch();
    this.isPlaying = false;
    this.loadedTrackKey = null;
    this.resetAudioElement();
    this.retryAndResume(track, { fromError: true, reload });
    return true;
  }

  attemptAudioPlay(retriesLeft = 1) {
    if (!this.audio) return;
    const playGen = this.loadGeneration;
    const audio = this.audio;
    this.startPlaybackWatch();
    const playResult = audio.play();
    if (!playResult || typeof playResult.catch !== 'function') return;

    playResult.catch((error) => {
      if (playGen !== this.loadGeneration || audio !== this.audio || !this.wantsPlay) return;
      const aborted = error?.name === 'AbortError';
      if (aborted && !this.playbackWatch) return;
      if (aborted) this.logInterruption('AbortError');
      if (error?.name !== 'NotAllowedError' && retriesLeft > 0) {
        this.cancelPlayRetry();
        this.playRetryTimer = setTimeout(() => {
          this.playRetryTimer = null;
          if (this.wantsPlay && playGen === this.loadGeneration && this.audio === audio) {
            if (this.playbackWatch && !this.canRecoverPlayback()) return;
            this.attemptAudioPlay(retriesLeft - 1);
          }
        }, 200);
        return;
      }
      console.error('Play failed:', error);
      if (error?.name === 'NotAllowedError') {
        this.pause();
        return;
      }
      if (this.playbackWatch && !this.canRecoverPlayback()) return;
      this.handleMediaError(this.currentTrack.audioUrl, { stalled: aborted });
    });
  }

  play() {
    // Nothing is queued until the user picks a track; pressing play on an idle
    // player should do nothing rather than ask the element to play no source.
    if (!this.audio || !this.currentTrack) return;
    this.cancelPlayRetry();
    this.hasUserInteracted = true;
    this.wantsPlay = true;
    // If playback was paused/cancelled mid-resolve or restored from persistence,
    // the current track is not loaded into <audio> yet: lazily load it.
    if (!this.hasLoadedCurrentTrack()) {
      if (!this.queue[this.currentIndex]) {
        this.queue = [this.currentTrack];
        this.currentIndex = 0;
        this.shuffleVisited = new Set();
        this.generateShuffledIndices();
      }
      if (this.queue[this.currentIndex]) {
        this.loadCurrentTrack().then(track => {
          if (track && this.wantsPlay && this.hasLoadedCurrentTrack()) {
            this.attemptAudioPlay(1);
          }
        });
        return;
      }
    }
    this.attemptAudioPlay(1);
  }

  pause() {
    this.stopPlaybackWatch();
    this.cancelPlayRetry();
    this.hasUserInteracted = true;
    this.wantsPlay = false;
    this.isResolving = false;
    this.consecutiveFailures = 0;
    // Invalidate any in-flight stream resolve/retry so pausing stops a failing
    // skip-loop immediately instead of advancing to the next song.
    this.loadGeneration += 1;
    this.cancelPrefetch();
    this.cancelHint();
    if (this.audio) this.audio.pause();
    this.isPlaying = false;
    this.notify('pause');
    this.persistPlaybackState({ immediate: true });
  }

  togglePlay() {
    if (this.playbackWatch && this.audio.paused && !this.audio.ended) this.play();
    else if (this.isPlaying || this.wantsPlay || this.isResolving) this.pause();
    else this.play();
  }

  addToQueue(track) {
    if (!track) return false;
    this.hasUserInteracted = true;
    const wasEmpty = this.upNext.length === 0;
    this.upNext = [...this.upNext, track];
    this.notify('queuechange', { upNext: this.upNext });
    this.persistPlaybackState({ immediate: true });
    if (wasEmpty && this.isPlaying) {
      this.prefetchUpcoming();
    }
    return true;
  }

  removeFromQueue(index) {
    if (index < 0 || index >= this.upNext.length) return false;
    this.hasUserInteracted = true;
    this.upNext = this.upNext.filter((_, i) => i !== index);
    this.notify('queuechange', { upNext: this.upNext });
    this.persistPlaybackState({ immediate: true });
    if ((index === 0 || this.upNext.length <= 1) && (this.isPlaying || this.wantsPlay)) {
      this.schedulePrefetch();
    }
    return true;
  }

  moveInQueue(fromIndex, toIndex) {
    if (
      !Number.isInteger(fromIndex)
      || !Number.isInteger(toIndex)
      || fromIndex < 0
      || toIndex < 0
      || fromIndex >= this.upNext.length
      || toIndex >= this.upNext.length
      || fromIndex === toIndex
    ) {
      return false;
    }
    this.hasUserInteracted = true;
    const nextUpNext = [...this.upNext];
    const [moved] = nextUpNext.splice(fromIndex, 1);
    nextUpNext.splice(toIndex, 0, moved);
    this.upNext = nextUpNext;
    this.notify('queuechange', { upNext: this.upNext });
    this.persistPlaybackState({ immediate: true });
    if (fromIndex === 0 || toIndex === 0) {
      this.prefetchUpcoming();
    }
    return true;
  }

  clearQueue() {
    if (this.upNext.length === 0) return false;
    this.hasUserInteracted = true;
    this.upNext = [];
    this.notify('queuechange', { upNext: this.upNext });
    this.persistPlaybackState({ immediate: true });
    if (this.isPlaying || this.wantsPlay) {
      this.schedulePrefetch();
    }
    return true;
  }

  playFromQueue(index) {
    if (index < 0 || index >= this.upNext.length) return;
    this.hasUserInteracted = true;
    this.wantsPlay = true;
    this.consecutiveFailures = 0;
    this.clearPendingRestore();
    this.restoredDuration = 0;
    const track = this.upNext[index];
    this.upNext = this.upNext.filter((_, i) => i !== index);
    this.notify('queuechange', { upNext: this.upNext });
    this.persistPlaybackState({ immediate: true });
    if (this.queue.length === 0) {
      this.setQueue([track], 0).then(t => { if (t && this.wantsPlay) this.play(); });
    } else {
      const insertAt = this.currentIndex + 1;
      this.queue.splice(insertAt, 0, track);
      this.shiftShuffleVisited(insertAt);
      this.currentIndex = insertAt;
      if (this.shuffle) this.insertShuffledIndex(this.currentIndex, this.currentIndex - 1);
      this.loadCurrentTrack().then(t => { if (t && this.wantsPlay) this.play(); });
    }
  }

  getUpNext() {
    return this.upNext;
  }

  next({ fromFailure = false } = {}) {
    this.hasUserInteracted = true;
    this.clearPendingRestore();
    this.restoredDuration = 0;
    if (!fromFailure) {
      this.consecutiveFailures = 0;
      this.wantsPlay = true;
    }
    const queued = this.upNext[0];
    if (queued) {
      this.upNext = this.upNext.slice(1);
      this.notify('queuechange', { upNext: this.upNext });
      this.persistPlaybackState({ immediate: true });
      if (this.queue.length === 0) {
        this.setQueue([queued], 0).then(track => {
          if (track && this.wantsPlay) this.play();
        });
      } else {
        const insertAt = this.currentIndex + 1;
        this.queue.splice(insertAt, 0, queued);
        this.shiftShuffleVisited(insertAt);
        this.currentIndex = insertAt;
        if (this.shuffle) this.insertShuffledIndex(this.currentIndex, this.currentIndex - 1);
        this.loadCurrentTrack().then(track => {
          if (track && this.wantsPlay) this.play();
        });
      }
      return;
    }
    if (this.queue.length === 0) return;
    this.currentIndex = this.getNextIndex();
    this.loadCurrentTrack().then(track => {
      if (track && this.wantsPlay) this.play();
    });
  }

  previous() {
    if (this.queue.length === 0) return;
    this.hasUserInteracted = true;
    this.consecutiveFailures = 0;
    this.wantsPlay = true;
    if (this.hasLoadedCurrentTrack() && this.audio.currentTime > 3) {
      this.seek(0);
    } else {
      this.clearPendingRestore();
      this.restoredDuration = 0;
      this.currentIndex = this.getPrevIndex();
      this.loadCurrentTrack().then(track => {
        if (track && this.wantsPlay) this.play();
      });
    }
  }

  seek(time) {
    this.hasUserInteracted = true;
    const rawTime = Number(time);
    const requested = Number.isFinite(rawTime) && rawTime > 0 ? rawTime : 0;
    const hasLoadedAudio = Boolean(
      this.hasLoadedCurrentTrack()
      && Number.isFinite(this.audio.duration)
      && this.audio.duration > 0
    );

    if (hasLoadedAudio) {
      if (
        this.currentTrack?.previewOnly === true
        && requested > this.audio.duration
        && this.canRetry(this.currentTrack)
      ) {
        const effectiveDur = this.getEffectiveDuration();
        const target = effectiveDur > 0 ? Math.min(requested, effectiveDur) : requested;
        this.pendingRestoreTime = target;
        this.pendingRestoreTrackKey = trackKey(this.currentTrack);
        this.notify('seek', target);
        this.persistPlaybackState({ immediate: true });
        this.retryAndResume(this.currentTrack);
        return;
      }
      this.clearPendingRestore();
      const clamped = Math.max(0, Math.min(requested, this.audio.duration));
      this.audio.currentTime = clamped;
      this.resetProgress(clamped);
      this.notify('seek', clamped);
      this.persistPlaybackState({ immediate: true });
      return;
    }

    const effectiveDuration = this.getEffectiveDuration();
    const clamped = effectiveDuration > 0
      ? Math.max(0, Math.min(requested, effectiveDuration))
      : 0;
    if (clamped > 0 && this.currentTrack) {
      this.pendingRestoreTime = clamped;
      this.pendingRestoreTrackKey = trackKey(this.currentTrack);
    } else {
      this.clearPendingRestore();
    }
    this.notify('seek', clamped);
    this.persistPlaybackState({ immediate: true });
  }

  getMetadataDuration() {
    const track = this.currentTrack;
    if (!track) return 0;
    if (track.fullLength && this.hasLoadedCurrentTrack() && this.audio?.duration > 0) return this.audio.duration;
    return Number(track.duration) || Number(track.resolvedDuration) || this.restoredDuration || 0;
  }

  getEffectiveDuration() {
    const audioDuration = this.hasLoadedCurrentTrack() ? (this.audio?.duration || 0) : 0;
    if (!Number.isFinite(audioDuration) || audioDuration <= 0) return this.getMetadataDuration();
    if (this.currentTrack?.fullLength) return audioDuration;
    return Math.max(audioDuration, this.getMetadataDuration());
  }

  setVolume(vol) {
    this.volume = Math.max(0, Math.min(1, vol));
    if (this.volume > 0) this.lastAudibleVolume = this.volume;
    if (this.audio) this.audio.volume = this.volume;
    this.notify('volumechange', this.volume);
    saveSettings({ volume: this.volume, lastAudibleVolume: this.lastAudibleVolume });
  }

  toggleMute() {
    this.setVolume(this.volume > 0 ? 0 : this.lastAudibleVolume);
    saveSettings({ volume: this.volume, lastAudibleVolume: this.lastAudibleVolume });
  }

  toggleShuffle() {
    this.shuffle = !this.shuffle;
    // Turning it on rebuilds the order around the track that is playing, so
    // the songs already heard do not come back before the ones that have not.
    if (this.shuffle) this.shuffledIndices = this.buildShuffledOrder();
    this.notify('shufflechange', this.shuffle);
    this.schedulePrefetch();
    saveSettings({ shuffle: this.shuffle });
  }

  toggleRepeat() {
    const modes = ['off', 'all', 'one'];
    const currentIndex = modes.indexOf(this.repeat);
    this.repeat = modes[(currentIndex + 1) % modes.length];
    this.notify('repeatchange', this.repeat);
    saveSettings({ repeat: this.repeat });
  }

  getCurrentTime() {
    if (this.hasLoadedCurrentTrack()) {
      const audioTime = this.audio?.currentTime;
      if (Number.isFinite(audioTime) && audioTime > 0) return audioTime;
    }
    if (this.pendingRestoreTime !== null) {
      return this.pendingRestoreTime;
    }
    return 0;
  }

  getDuration() {
    return this.audio?.duration || 0;
  }

  getState() {
    return {
      currentTrack: this.currentTrack,
      isPlaying: this.isPlaying,
      volume: this.volume,
      currentTime: this.getCurrentTime(),
      duration: this.getEffectiveDuration(),
      audioDuration: this.getDuration(),
      metadataDuration: this.getMetadataDuration(),
      shuffle: this.shuffle,
      repeat: this.repeat,
      queue: this.queue,
      upNext: this.upNext,
      currentIndex: this.currentIndex
    };
  }

  handleEnded() {
    this.stopPlaybackWatch();
    this.isPlaying = false;
    this.persistPlaybackState({ immediate: true });
    const track = this.currentTrack;

    // A 30-second preview ran out. Swap in the full-length stream while the
    // track still has an attempt left; when the retry fails it has already
    // skipped past this track, so there is nothing left to do here.
    if (track?.previewOnly === true && this.canRetry(track)) {
      const hadPendingTarget = this.pendingRestoreTime !== null;
      this.retryTrack(track).then(resolved => {
        if (resolved?.fullLength && this.wantsPlay && this.currentTrack === resolved) {
          if (!hadPendingTarget && this.pendingRestoreTime === null) {
            this.seek(0);
          }
          this.play();
        }
      });
      return;
    }

    this.advanceAfterEnded();
  }

  advanceAfterEnded() {
    if (this.repeat === 'one') {
      this.seek(0);
      this.play();
      return;
    }

    if (this.upNext.length > 0) {
      this.next();
      return;
    }

    // Every track has had its turn: the cycle is over. With repeat off that
    // ends the queue - the shuffle used to keep wrapping round the same order
    // for ever, so "repeat off" meant nothing while it was on. With repeat
    // all the next cycle is a fresh shuffle.
    if (this.shuffle && this.shuffleVisited.size >= this.queue.length) {
      if (this.repeat === 'off') {
        this.pause();
        this.seek(0);
        return;
      }
      this.shuffleVisited = new Set();
      this.generateShuffledIndices();
    }

    if (this.repeat === 'all' || this.currentIndex < this.queue.length - 1 || this.shuffle) {
      this.next();
    } else {
      this.pause();
      this.seek(0);
    }
  }

  // Loads and plays a song, optionally within a queue. Playback starts at the
  // song itself, so callers pass the list they want to keep playing through.
  playSong(song, queue = null) {
    if (!song) return Promise.resolve(null);
    this.wantsPlay = true;
    const list = Array.isArray(queue) && queue.length > 0 ? queue : [song];
    const index = list.findIndex(s => s?.id === song.id);
    return this.setQueue(list, index === -1 ? 0 : index).then(track => {
      if (track && this.wantsPlay) this.play();
      return track;
    });
  }
}

export const audioPlayer = new AudioPlayerService();
