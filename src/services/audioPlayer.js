import { isEphemeralStreamUrl, isExpiredStreamUrl } from './streamUrl.js';

// Resolved stream URLs are short-lived CDN links, so the cache is bounded and
// expires: a stale entry must fall back to a fresh lookup rather than fail.
const RESOLVED_STREAM_TTL_MS = 30 * 60 * 1000;
const RESOLVED_STREAM_CACHE_LIMIT = 24;
// Let the current track settle before spending a resolver round trip on the
// next one, so skipping does not stack several lookups behind each other.
const PREFETCH_DELAY_MS = 250;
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
    this.initAudio();
  }

  initAudio() {
    if (typeof window !== 'undefined') {
      this.audio = new Audio();
      this.audio.volume = this.volume;
      this.audio.addEventListener('timeupdate', () => this.notify('timeupdate'));
      this.audio.addEventListener('ended', () => this.handleEnded());
      this.audio.addEventListener('play', () => {
        this.isPlaying = true;
        this.notify('play');
      });
      this.audio.addEventListener('playing', () => {
        if (this.currentTrack) this.clearFailures(this.currentTrack);
        this.consecutiveFailures = 0;
      });
      this.audio.addEventListener('pause', () => {
        this.isPlaying = false;
        this.notify('pause');
      });
      this.audio.addEventListener('loadedmetadata', () => {
        // Backstop for a "full" stream that turns out to be a 30s clip - the
        // resolver cannot catch it when the provider reported no duration. One
        // retry, then give up on the track rather than loop.
        const seconds = this.audio.duration;
        const expectedDur = Number(this.currentTrack?.metadataDuration);
        const isKnownShort = Number.isFinite(expectedDur) && expectedDur > 0 && expectedDur < PREVIEW_MAX_SECONDS;
        if (!this.currentTrack?.offline && this.currentTrack?.fullLength && !isKnownShort && Number.isFinite(seconds) && seconds > 0 && seconds < PREVIEW_MAX_SECONDS && this.canRetry(this.currentTrack)) {
          this.retryAndResume(this.currentTrack, { fromError: true });
          return;
        }
        this.notify('loadedmetadata');
      });
      this.audio.addEventListener('durationchange', () => {
        this.notify('durationchange');
      });
      this.audio.addEventListener('error', () => {
        const erroredSrc = this.audio.getAttribute('src');
        if (!erroredSrc) return;
        // A resolved URL can still 404, expire or be region blocked. Treat it
        // as a failed attempt so the track is retried instead of leaving the
        // player silently stuck on a dead source.
        this.handleMediaError(erroredSrc);
        this.notify('error');
      });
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
      this.audio.removeAttribute('src');
      this.audio.load();
    } catch {
      // Ignore detach errors on mock or uninitialized media elements.
    }

    const offline = { ...track, audioUrl: url, fullLength: true, previewOnly: false, offline: true };
    this.currentTrack = offline;
    this.audio.src = url;
    this.audio.load();
    this.notify('trackchange', offline);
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
  resolveStream(track, { forceRefresh = false, background = false } = {}) {
    const key = trackKey(track);
    if (!forceRefresh) {
      const cached = this.getCachedResolution(track);
      if (cached) return Promise.resolve(cached);

      const inflight = this.resolutionInflight.get(key);
      if (inflight) return inflight;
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
        this.resolutionInflight.delete(key);
      });

    this.resolutionInflight.set(key, promise);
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
  retryTrack(track, { fromError = false } = {}) {
    if (!this.canRetry(track)) {
      this.giveUpOn(track, fromError ? 'playback-failed' : 'no-full-length-source');
      return Promise.resolve(null);
    }

    this.recordFailure(track);
    this.notify('resolving', { track, isRetry: true });

    return this.loadCurrentTrack({ isRetry: true, forceRefresh: true });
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
  hintTrack(track) {
    if (!track || !this.needsFullAudio(track)) return;

    // Only the last hint counts. Moving down a list would otherwise queue a
    // resolve for every row it passed.
    if (this.hintTimer) clearTimeout(this.hintTimer);

    this.hintTimer = setTimeout(() => {
      this.hintTimer = null;
      // Whatever is already being resolved has the yt-dlp process; adding a
      // second one here is what the one-in-flight rule exists to prevent.
      if (this.resolutionInflight.size > 0) return;
      this.resolveStream(track, { background: true }).catch(error => {
        console.warn('[AudioPlayer] Hint failed for:', track.title, error);
      });
    }, HINT_DELAY_MS);
  }

  schedulePrefetch() {
    this.cancelPrefetch();
    if (!this.streamResolver || this.queue.length < 2) return;
this.prefetchTimer = setTimeout(() => {
      this.prefetchTimer = null;
      this.prefetchUpcoming();
    }, PREFETCH_DELAY_MS);
  }

  // Resolves the upcoming tracks while the current one plays so a skip or a
  // natural end starts immediately instead of waiting on yt-dlp.
  //
  // Two tracks ahead rather than one. yt-dlp is a child process and takes about
  // four seconds to hand back an audio URL, so a single-track prefetch only
  // helps a skip made after it lands: skipping twice inside those four seconds
  // still waits. Two ahead covers skipping to the next track and the one after
  // it, which is as deep as is useful before the queue has moved under us.
  //
  // Still strictly one lookup in flight at a time, so this costs a second
  // concurrent yt-dlp process at most, not six.
  prefetchUpcoming() {
    const upcoming = [];
    let index = this.currentIndex;

    for (let step = 0; step < PREFETCH_DEPTH; step++) {
      index = this.advanceIndex(index, 1);
      if (index === null || index === this.currentIndex) break;
      const next = this.queue[index];
      if (next && this.needsFullAudio(next)) upcoming.push(next);
    }

    for (const track of upcoming) {
      if (this.resolutionInflight.size > 0) return;
      // Already-resolved tracks are skipped by resolveStream itself.
      this.resolveStream(track, { background: true }).catch(error => {
        console.warn('[AudioPlayer] Prefetch failed for:', track.title, error);
      });
    }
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

  stopCurrentAudio() {
    if (!this.audio) return;
    this.audio.pause();
    this.audio.removeAttribute('src');
    this.audio.load();
    this.isPlaying = false;
  }

  async loadCurrentTrack({ isRetry = false, forceRefresh = false } = {}) {
    const generation = ++this.loadGeneration;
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
    this.notify('resolving', { track, isRetry });
    this.currentTrack = track;

    const resolution = await this.resolveStream(track, { forceRefresh });

    if (generation !== this.loadGeneration || trackKey(this.queue[this.currentIndex]) !== requestedKey) return null;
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

    const hasFallbackUrl = Boolean(track.audioUrl) && !isEphemeralStreamUrl(track.audioUrl);
    if (!hasFallbackUrl) {
      // Nothing to fall back to. Retry once with a fresh lookup before
      // declaring the track unplayable.
      if (!isRetry && this.wantsPlay && this.canRetry(track)) return this.retryTrack(track);
      this.giveUpOn(track, resolution.reason);
      return null;
    }

    if (isRetry) {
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
    this.shuffleVisited = new Set(
      [...this.shuffleVisited].map((value) => (value >= index ? value + 1 : value))
    );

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
      this.audio.removeAttribute('src');
      this.audio.load();
    } catch {
      // Ignore detach errors on mock or uninitialized media elements.
    }

    this.currentTrack = track;
    this.audio.src = track.audioUrl;
    this.audio.load();
    this.notify('trackchange', track);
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
  handleMediaError(erroredSrc = null) {
    const track = this.currentTrack;
    if (!track) return;
    if (erroredSrc && track.audioUrl && erroredSrc !== track.audioUrl) return;
    this.resolvedStreams.delete(trackKey(track));
    this.retryAndResume(track, { fromError: true });
  }

  play() {
    // Nothing is queued until the user picks a track; pressing play on an idle
    // player should do nothing rather than ask the element to play no source.
    if (!this.audio || !this.currentTrack) return;
    this.wantsPlay = true;
    // If playback was paused/cancelled mid-resolve, no src is loaded yet: re-trigger load.
    if (!this.audio.getAttribute('src') && this.queue[this.currentIndex]) {
      this.loadCurrentTrack().then(track => {
        if (track && this.wantsPlay && this.audio?.getAttribute('src')) {
          this.audio.play().catch(e => {
            if (e?.name !== 'AbortError') console.error('Play failed:', e);
          });
        }
      });
      return;
    }
    this.audio.play().catch(e => {
      if (e?.name !== 'AbortError') console.error('Play failed:', e);
    });
  }

  pause() {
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
  }

  togglePlay() {
    if (this.isPlaying || this.wantsPlay || this.isResolving) this.pause();
    else this.play();
  }

  addToQueue(track) {
    if (!track) return false;
    this.upNext = [...this.upNext, track];
    this.notify('queuechange', { upNext: this.upNext });
    return true;
  }

  removeFromQueue(index) {
    if (index < 0 || index >= this.upNext.length) return false;
    this.upNext = this.upNext.filter((_, i) => i !== index);
    this.notify('queuechange', { upNext: this.upNext });
    return true;
  }

  clearQueue() {
    if (this.upNext.length === 0) return false;
    this.upNext = [];
    this.notify('queuechange', { upNext: this.upNext });
    return true;
  }

  playFromQueue(index) {
    if (index < 0 || index >= this.upNext.length) return;
    const track = this.upNext[index];
    this.upNext = this.upNext.filter((_, i) => i !== index);
    this.notify('queuechange', { upNext: this.upNext });
    if (this.queue.length === 0) {
      this.setQueue([track], 0).then(t => { if (t) this.play(); });
    } else {
      this.queue.splice(this.currentIndex + 1, 0, track);
      this.currentIndex += 1;
      if (this.shuffle) this.insertShuffledIndex(this.currentIndex, this.currentIndex - 1);
      this.loadCurrentTrack().then(t => { if (t) this.play(); });
    }
  }

  getUpNext() {
    return this.upNext;
  }

  next({ fromFailure = false } = {}) {
    if (!fromFailure) {
      this.consecutiveFailures = 0;
      this.wantsPlay = true;
    }
    const queued = this.upNext[0];
    if (queued) {
      this.upNext = this.upNext.slice(1);
      this.notify('queuechange', { upNext: this.upNext });
      if (this.queue.length === 0) {
        this.setQueue([queued], 0).then(track => {
          if (track && this.wantsPlay) this.play();
        });
      } else {
        this.queue.splice(this.currentIndex + 1, 0, queued);
        this.currentIndex += 1;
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
    this.consecutiveFailures = 0;
    this.wantsPlay = true;
    if (this.audio && this.audio.currentTime > 3) {
      this.seek(0);
    } else {
      this.currentIndex = this.getPrevIndex();
      this.loadCurrentTrack().then(track => {
        if (track && this.wantsPlay) this.play();
      });
    }
  }

  seek(time) {
    if (this.audio) {
      this.audio.currentTime = Math.max(0, Math.min(time, this.audio.duration || 0));
      this.notify('seek', this.audio.currentTime);
    }
  }

  getMetadataDuration() {
    const track = this.currentTrack;
    if (!track) return 0;
    if (track.fullLength && this.audio?.duration > 0) return this.audio.duration;
    return Number(track.duration) || Number(track.resolvedDuration) || 0;
  }

  getEffectiveDuration() {
    const audioDuration = this.audio?.duration || 0;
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
    return this.audio?.currentTime || 0;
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
    const track = this.currentTrack;

    // A 30-second preview ran out. Swap in the full-length stream while the
    // track still has an attempt left; when the retry fails it has already
    // skipped past this track, so there is nothing left to do here.
    if (track?.previewOnly === true && this.canRetry(track)) {
      this.retryTrack(track).then(resolved => {
        if (resolved?.fullLength) {
          this.seek(0);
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