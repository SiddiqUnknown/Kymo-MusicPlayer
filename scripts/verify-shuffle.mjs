// Checks the shuffle rules: the order survives a track being inserted, the
// songs that have been heard do not come back in the same cycle, and a
// shuffled queue ends when repeat is off.
//
// Run: node scripts/verify-shuffle.mjs

import assert from 'node:assert/strict';

import { AudioPlayerService } from '../src/services/audioPlayer.js';
import { addSongToPlaylist } from '../src/services/library.js';
import { clearSearchHistory, readSearchHistory, rememberSearch } from '../src/services/searchHistory.js';

const track = (id) => ({ id, title: id.toUpperCase(), artist: 'Artist', duration: 200 });

const player = () => {
  const service = new AudioPlayerService();
  service.repeat = 'off';
  return service;
};

const ids = ['a', 'b', 'c', 'd', 'e', 'f'];

// A track that was inserted joins the order next to the one playing. The rest
// of the plan stays where it was: re-shuffling the whole queue makes a song
// play twice before another has had its turn.
{
  const service = player();
  service.setQueue(ids.map(track), 0);
  service.toggleShuffle();

  const before = [...service.shuffledIndices];
  const playing = service.currentIndex;
  const insertAt = playing + 1;

  service.addToQueue(track('x'));
  service.next();

  const after = service.shuffledIndices;
  const othersBefore = before.filter((index) => index !== playing);
  const othersAfter = after.filter((index) => index !== playing && index !== insertAt);
  assert.deepStrictEqual(othersAfter, othersBefore.map((index) => (index >= insertAt ? index + 1 : index)),
    'the order of the other tracks must not change when one is inserted');
  assert.ok(after.includes(insertAt), 'the inserted track is in the order');
  assert.strictEqual(after.indexOf(insertAt), after.indexOf(playing) + 1,
    'the inserted track plays right after the one that was playing');
}

// The songs already heard do not come back before the ones that have not.
{
  const service = player();
  service.setQueue(ids.map(track), 0);
  service.toggleShuffle();

  const heard = new Set();
  for (let step = 0; step < ids.length; step++) {
    heard.add(service.currentIndex);
    service.next();
  }

  const played = [];
  for (let step = 0; step < ids.length; step++) {
    played.push(service.currentIndex);
    service.next();
  }
  assert.strictEqual(new Set(played).size, ids.length,
    'a cycle plays every track exactly once before repeating any');
}

// Turning the shuffle on halfway through a queue puts the songs that have
// been heard at the end, so they do not come back first.
{
  const service = player();
  service.setQueue(ids.map(track), 0);
  service.next();
  service.next();

  // The track playing is the anchor of the new order, not one of the songs
  // that have been heard.
  const heard = new Set([...service.shuffleVisited].filter((index) => index !== service.currentIndex));
  service.toggleShuffle();

  const order = service.shuffledIndices;
  assert.strictEqual(order[0], service.currentIndex, 'the track playing stays first');

  const unheard = order.filter((index) => !heard.has(index));
  const firstHeard = order.findIndex((index) => heard.has(index));
  assert.ok(firstHeard > 0, 'the songs already heard are not next');
  assert.ok(firstHeard >= order.length - unheard.length,
    'the songs already heard come after the ones that have not');
  assert.strictEqual(unheard.length, ids.length - heard.size,
    'every song that has not been heard is still in the order');
}

// With repeat off, a shuffled queue ends once every track has had its turn.
{
  const service = player();
  service.setQueue(ids.map(track), 0);
  service.toggleShuffle();
  for (let step = 0; step < ids.length - 1; step++) service.next();

  const last = service.currentIndex;
  service.advanceAfterEnded();
  assert.strictEqual(service.currentIndex, last,
    'the queue must stop at the end of the cycle instead of starting it again');
}

// With repeat all, the next cycle is a fresh shuffle.
{
  const service = player();
  service.repeat = 'all';
  service.setQueue(ids.map(track), 0);
  service.toggleShuffle();
  for (let step = 0; step < ids.length - 1; step++) service.next();

  const lastIndexBeforeWrap = service.currentIndex;
  service.advanceAfterEnded();
  assert.notStrictEqual(service.currentIndex, lastIndexBeforeWrap,
    'the queue goes on to the next cycle');
  assert.strictEqual(service.shuffleVisited.size, 1,
    'the next cycle starts with only the track it is on');
}

// A valid index always has a next: a null here would make the next button
// play the same song again.
{
  const service = player();
  service.setQueue(ids.map(track), 0);
  service.toggleShuffle();
  for (let index = 0; index < ids.length; index++) {
    assert.notStrictEqual(service.advanceIndex(index, 1), null,
      `the track at ${index} must have a next`);
  }
}

// setQueue clones the caller's list so inserting via next() does not mutate it.
{
  const source = ids.map(track);
  const service = player();
  service.setQueue(source, 0);
  service.addToQueue(track('z'));
  assert.strictEqual(source.length, ids.length, 'caller array is not mutated');
}

// upNext plays before the end-of-cycle stop when repeat is off.
{
  const service = player();
  service.setQueue(ids.map(track), 0);
  service.toggleShuffle();
  for (let step = 0; step < ids.length - 1; step++) service.next();
  service.addToQueue(track('up-next-1'));
  service.advanceAfterEnded();
  assert.strictEqual(service.queue[service.currentIndex].id, 'up-next-1',
    'queued upNext track plays before shuffle cycle stops');
}

// Stale async stream resolutions are ignored, media errors retry at most
// MAX_LOAD_ATTEMPTS times without resetting failures prematurely, and resume
// playback when the user intended to play.
{
  const listeners = {};
  const fakeAudio = {
    volume: 1,
    duration: 200,
    currentTime: 0,
    _src: '',
    playCalls: 0,
    set src(v) { this._src = v; },
    get src() { return this._src; },
    getAttribute(name) { return name === 'src' ? (this._src || null) : null; },
    removeAttribute(name) { if (name === 'src') this._src = ''; },
    load() {},
    pause() { listeners.pause?.(); },
    play() {
      this.playCalls += 1;
      listeners.play?.();
      return Promise.resolve();
    },
    addEventListener(ev, fn) { listeners[ev] = fn; }
  };

  const prevWindow = globalThis.window;
  const prevAudio = globalThis.Audio;
  globalThis.window = {};
  globalThis.Audio = function FakeAudio() { return fakeAudio; };

  try {
    // 1. Stale loadGeneration check.
    {
      let resolveFirst;
      const service = new AudioPlayerService();
      service.repeat = 'off';
      service.setStreamResolver(() => new Promise((r) => { resolveFirst = r; }));
      const firstPromise = service.playSong({ id: 'slow', title: 'Slow', artist: 'A', requiresFullAudio: true });
      service.setStreamResolver(async (t) => ({ success: true, data: { audioUrl: `https://example.com/${t.id}.mp3`, provider: 'test' } }));
      const secondTrack = await service.playSong({ id: 'fast', title: 'Fast', artist: 'B', requiresFullAudio: true });
      resolveFirst({ success: true, data: { audioUrl: 'https://example.com/slow-late.mp3', provider: 'test' } });
      const firstResult = await firstPromise;
      assert.strictEqual(firstResult, null, 'stale resolution does not commit');
      assert.strictEqual(secondTrack.id, 'fast', 'newer track stays active');
      assert.strictEqual(service.currentTrack.id, 'fast');
    }

    // 2. Retry bounds + resume intent on media error.
    {
      fakeAudio.playCalls = 0;
      const flush = () => new Promise((r) => setTimeout(r, 0));
      let resolveCalls = 0;
      const unplayable = [];
      const service = new AudioPlayerService();
      service.repeat = 'off';
      service.subscribe((ev, data) => { if (ev === 'unplayable') unplayable.push(data.track.id); });
      service.setStreamResolver(async (t) => {
        resolveCalls += 1;
        return { success: true, data: { audioUrl: `https://example.com/${t.id}-${resolveCalls}.mp3`, provider: 'test' } };
      });
      await service.playSong({ id: 'bad', title: 'Bad', artist: 'A', requiresFullAudio: true });
      assert.strictEqual(fakeAudio.playCalls, 1);

      // Simulate 3 media errors (initial + 2 retries = MAX_LOAD_ATTEMPTS retries then give up).
      listeners.error();
      await flush();
      assert.strictEqual(fakeAudio.playCalls, 2, 'resumes playback after first retry');

      listeners.error();
      await flush();
      listeners.error();
      await flush();
      assert.deepStrictEqual(unplayable, ['bad'], 'gives up cleanly after MAX_LOAD_ATTEMPTS without looping');
    }

    // 3. playSong sets wantsPlay before async load so immediate load() error still resumes on retry,
    //    and handleMediaError evicts the failing entry from resolvedStreams.
    {
      fakeAudio.playCalls = 0;
      const flush = () => new Promise((r) => setTimeout(r, 0));
      let calls = 0;
      const service = new AudioPlayerService();
      service.repeat = 'off';
      service.setStreamResolver(async (t) => {
        calls += 1;
        return { success: true, data: { audioUrl: `https://example.com/${t.id}-${calls}.mp3`, provider: 'test' } };
      });

      const origLoad = fakeAudio.load;
      let firedDuringLoad = false;
      fakeAudio.load = () => {
        if (!firedDuringLoad && fakeAudio._src.endsWith('-1.mp3')) {
          firedDuringLoad = true;
          assert.strictEqual(service.wantsPlay, true, 'playSong must set wantsPlay before loading');
          assert.strictEqual(service.resolvedStreams.size, 1, 'resolved stream cached before error');
          listeners.error();
          assert.strictEqual(service.resolvedStreams.size, 0, 'handleMediaError evicts failing stream from cache');
        }
      };

      try {
        await service.playSong({ id: 'immediate-err', title: 'Immediate Err', artist: 'A', requiresFullAudio: true });
        await flush();
        assert.strictEqual(calls, 2, 'retries after immediate load error');
        assert.ok(fakeAudio.playCalls >= 1, 'resumes playback after immediate-error retry');
      } finally {
        fakeAudio.load = origLoad;
      }
    }

    // 4. Expired googlevideo.com URL persisted with fullLength:true still resolves fresh stream on initial play.
    {
      fakeAudio.playCalls = 0;
      let calls = 0;
      const service = new AudioPlayerService();
      service.repeat = 'off';
      service.setStreamResolver(async (t) => {
        calls += 1;
        return { success: true, data: { audioUrl: `https://fresh.example.com/${t.id}-${calls}.mp3`, provider: 'yt-dlp' } };
      });
      await service.playSong({
        id: 'expired-gv',
        title: 'Expired Track',
        artist: 'A',
        audioUrl: 'https://rr1---sn-test.googlevideo.com/videoplayback?expire=1000&itag=251',
        fullLength: true,
        requiresFullAudio: true
      });
      assert.strictEqual(calls, 1, 'expired googlevideo URL triggers resolver on initial play');
      assert.strictEqual(fakeAudio._src, 'https://fresh.example.com/expired-gv-1.mp3');
    }

    // 5. Non-expired direct URL with fullLength:true that fails <audio> error calls streamResolver on retry (force:true).
    {
      fakeAudio.playCalls = 0;
      const flush = () => new Promise((r) => setTimeout(r, 0));
      let calls = 0;
      let sawForce = false;
      const service = new AudioPlayerService();
      service.repeat = 'off';
      service.setStreamResolver(async (t) => {
        calls += 1;
        if (t.force) sawForce = true;
        return { success: true, data: { audioUrl: `https://recovered.example.com/${t.id}-${calls}.mp3`, provider: 'yt-dlp' } };
      });
      await service.playSong({
        id: 'direct-full',
        title: 'Direct Full',
        artist: 'A',
        audioUrl: 'https://rr1---sn-test.googlevideo.com/videoplayback?expire=9999999999&itag=251',
        fullLength: true,
        requiresFullAudio: true
      });
      assert.strictEqual(calls, 0, 'non-expired fullLength URL loads directly initially');
      listeners.error();
      await flush();
      assert.strictEqual(calls, 1, 'media error retry forces fresh resolution even for fullLength track');
      assert.strictEqual(sawForce, true, 'retry passes force:true to resolver');
      assert.strictEqual(fakeAudio._src, 'https://recovered.example.com/direct-full-1.mp3');
    }

    // 6. Stale <audio> error whose src does not match currentTrack.audioUrl is ignored.
    {
      fakeAudio.playCalls = 0;
      const flush = () => new Promise((r) => setTimeout(r, 0));
      let calls = 0;
      const service = new AudioPlayerService();
      service.repeat = 'off';
      service.setStreamResolver(async (t) => {
        calls += 1;
        return { success: true, data: { audioUrl: `https://current.example.com/${t.id}.mp3`, provider: 'yt-dlp' } };
      });
      await service.playSong({ id: 'curr-1', title: 'Current', artist: 'A', requiresFullAudio: true });
      assert.strictEqual(calls, 1);
      fakeAudio._src = 'https://stale.example.com/old.mp3';
      listeners.error();
      await flush();
      assert.strictEqual(calls, 1, 'stale audio element error must not trigger retry');
    }
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevAudio === undefined) delete globalThis.Audio;
    else globalThis.Audio = prevAudio;
  }
}

// 7. addSongToPlaylist strips ephemeral googlevideo.com URLs, fullLength, and resolvedProvider.
{
  const playlists = [{ id: 'liked', name: 'Liked Songs', songs: [] }];
  const { playlists: next, added } = addSongToPlaylist(playlists, 'liked', {
    id: 'yt:abc123',
    title: 'Sample Song',
    artist: 'Artist',
    duration: 210,
    audioUrl: 'https://rr1---sn-2uuxa3vh-ug36.googlevideo.com/videoplayback?expire=1795121734&itag=251',
    fullLength: true,
    resolvedProvider: 'yt-dlp',
    sourcePageUrl: 'https://www.youtube.com/watch?v=abc123'
  });
  assert.strictEqual(added, true);
  const stored = next[0].songs[0];
  assert.strictEqual(stored.audioUrl, null, 'ephemeral googlevideo URL is stripped on playlist add');
  assert.strictEqual('fullLength' in stored, false, 'fullLength is omitted when ephemeral URL stripped');
  assert.strictEqual('resolvedProvider' in stored, false, 'resolvedProvider is omitted when ephemeral URL stripped');
  assert.strictEqual(stored.requiresFullAudio, true);
  assert.strictEqual(stored.sourcePageUrl, 'https://www.youtube.com/watch?v=abc123');
}

// 8. Queue reordering (moveInQueue): immutability, bounds, events, and upNext-first prefetch chaining.
{
  const service = player();
  service.addToQueue(track('u1'));
  service.addToQueue(track('u2'));
  service.addToQueue(track('u3'));

  const beforeRef = service.getUpNext();
  const events = [];
  service.subscribe((ev, payload) => { if (ev === 'queuechange') events.push(payload.upNext.map((t) => t.id)); });

  // Boundary & invalid moves are no-ops.
  assert.strictEqual(service.moveInQueue(0, -1), false);
  assert.strictEqual(service.moveInQueue(2, 3), false);
  assert.strictEqual(service.moveInQueue(1, 1), false);
  assert.strictEqual(service.moveInQueue(0.5, 1), false);
  assert.strictEqual(events.length, 0);

  // Move u3 up to index 1.
  assert.strictEqual(service.moveInQueue(2, 1), true);
  assert.deepStrictEqual(service.getUpNext().map((t) => t.id), ['u1', 'u3', 'u2']);
  assert.deepStrictEqual(beforeRef.map((t) => t.id), ['u1', 'u2', 'u3'], 'previous upNext array must not be mutated');
  assert.strictEqual(events.length, 1);

  // Move u3 up to index 0 triggers prefetch of u3 then chains u1 (strictly 1 in flight at a time).
  let inflight = 0;
  let maxInflight = 0;
  const resolvedOrder = [];
  service.setStreamResolver(async (t) => {
    inflight += 1;
    maxInflight = Math.max(maxInflight, inflight);
    resolvedOrder.push(t.id);
    await new Promise((r) => setTimeout(r, 5));
    inflight -= 1;
    return {
      success: true,
      data: {
        audioUrl: `https://example.com/${t.id}.m4a`,
        provider: 'innertube:visionos',
        sourcePageUrl: `https://www.youtube.com/watch?v=${t.id}`
      }
    };
  });
  service.queue = [track('q0'), track('q1')];
  service.currentIndex = 0;
  service.currentTrack = service.queue[0];

  assert.strictEqual(service.moveInQueue(1, 0), true);
  assert.deepStrictEqual(service.getUpNext().map((t) => t.id), ['u3', 'u1', 'u2']);
  await new Promise((r) => setTimeout(r, 40));
  assert.deepStrictEqual(resolvedOrder, ['u3', 'u1'], 'prefetch prioritizes upNext and chains 2nd track');
  assert.strictEqual(maxInflight, 1, 'prefetch keeps strictly 1 background lookup in flight');
  assert.strictEqual(
    service.getCachedResolution(track('u3')).track.sourcePageUrl,
    'https://www.youtube.com/watch?v=u3',
    'rememberResolution backfills sourcePageUrl'
  );
}

// 9. Playback state persistence, hydration (sync localStorage + async native), and pendingRestoreTime seek.
{
  const makeLocalStorage = () => {
    const map = new Map();
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)); },
      removeItem: (k) => { map.delete(k); }
    };
  };

  const makeFakeAudio = () => {
    const listeners = {};
    let loadCalls = 0;
    const audio = {
      preload: '',
      volume: 1,
      duration: 0,
      currentTime: 0,
      _src: '',
      playCalls: 0,
      get loadCalls() { return loadCalls; },
      set src(v) { this._src = v; },
      get src() { return this._src; },
      getAttribute(name) { return name === 'src' ? (this._src || null) : null; },
      removeAttribute(name) { if (name === 'src') this._src = ''; },
      load() { loadCalls += 1; },
      pause() {},
      play() {
        this.playCalls += 1;
        listeners.play?.();
        return Promise.resolve();
      },
      addEventListener(ev, fn) { listeners[ev] = fn; },
      emit(ev) { listeners[ev]?.(); }
    };
    return audio;
  };

  const prevWindow = globalThis.window;
  const prevAudio = globalThis.Audio;
  const localStorageMock = makeLocalStorage();
  let savedNativeState = null;
  let currentAudio = makeFakeAudio();

  globalThis.window = {
    localStorage: localStorageMock,
    siddtifyApi: {
      playbackState: {
        load: async () => ({ status: savedNativeState ? 'loaded' : 'empty', state: savedNativeState }),
        save: async (state) => { savedNativeState = state; return { ok: true }; }
      }
    }
  };
  globalThis.Audio = function FakeAudio() { return currentAudio; };

  try {
    // 9a. Persist sanitized playback state and verify no redundant load() on empty initial src.
    const writer = new AudioPlayerService();
    assert.strictEqual(currentAudio.preload, 'auto', 'initAudio sets preload=auto');
    writer.setStreamResolver(async (t) => ({
      success: true,
      data: {
        audioUrl: 'https://rr1---sn-test.googlevideo.com/videoplayback?expire=9999999999&itag=140',
        provider: 'innertube:visionos',
        sourcePageUrl: `https://www.youtube.com/watch?v=${t.id}`
      }
    }));
    await writer.playSong({ id: 'rest-1', title: 'Restored Song', artist: 'Artist', duration: 240, requiresFullAudio: true });
    assert.strictEqual(currentAudio.loadCalls, 1, 'loadTrack skips redundant empty-src detach load()');
    writer.addToQueue({ id: 'up-1', title: 'Queued', artist: 'Artist', duration: 180 });
    currentAudio.duration = 240;
    currentAudio.currentTime = 75;
    writer.pause();

    const rawStored = JSON.parse(localStorageMock.getItem('siddtify:playback-state'));
    assert.strictEqual(rawStored.currentTrack.id, 'rest-1');
    assert.strictEqual(rawStored.currentTrack.audioUrl, null, 'ephemeral googlevideo URL is stripped before persisting');
    assert.strictEqual(rawStored.currentTrack.sourcePageUrl, 'https://www.youtube.com/watch?v=rest-1');
    assert.strictEqual(rawStored.currentTime, 75);
    assert.strictEqual(rawStored.upNext.length, 1);
    assert.ok(savedNativeState && savedNativeState.currentTrack.id === 'rest-1', 'state mirrored to native storage');

    // 9b. Synchronous hydration from localStorage on cold launch (paused, no trackchange).
    currentAudio = makeFakeAudio();
    const restored = new AudioPlayerService();
    const restoredEvents = [];
    restored.subscribe((ev) => restoredEvents.push(ev));
    assert.strictEqual(restored.currentTrack.id, 'rest-1');
    assert.strictEqual(restored.isPlaying, false);
    assert.strictEqual(restored.pendingRestoreTime, 75);
    assert.strictEqual(restored.getCurrentTime(), 75);
    assert.strictEqual(restored.getEffectiveDuration(), 240);
    assert.strictEqual(restored.getUpNext().length, 1);
    assert.strictEqual(currentAudio.getAttribute('src'), null, 'cold launch does not resolve audio automatically');

    // Pressing play lazily loads and applies pendingRestoreTime on loadedmetadata.
    restored.setStreamResolver(async () => ({
      success: true,
      data: { audioUrl: 'https://fresh.example.com/rest-1.m4a', provider: 'innertube:visionos' }
    }));
    restored.play();
    await new Promise((r) => setTimeout(r, 10));
    currentAudio.duration = 240;
    currentAudio.emit('loadedmetadata');
    assert.strictEqual(currentAudio.currentTime, 75, 'pendingRestoreTime applied on loadedmetadata');
    assert.strictEqual(restored.pendingRestoreTime, null, 'pendingRestoreTime cleared after applying');

    // 9c. Async native hydration when localStorage was dropped emits restore, NEVER trackchange.
    localStorageMock.removeItem('siddtify:playback-state');
    currentAudio = makeFakeAudio();
    const hydrated = new AudioPlayerService();
    assert.strictEqual(hydrated.currentTrack, null);
    const hydratedEvents = [];
    hydrated.subscribe((ev) => hydratedEvents.push(ev));
    const didHydrate = await hydrated.hydratePersistedState();
    assert.strictEqual(didHydrate, true);
    assert.strictEqual(hydrated.currentTrack.id, 'rest-1');
    assert.strictEqual(hydrated.pendingRestoreTime, 75);
    assert.ok(hydratedEvents.includes('restore'), 'async hydration emits restore');
    assert.ok(!hydratedEvents.includes('trackchange'), 'async hydration must NOT emit trackchange');

    // Seeking a cold-restored paused track before pressing Play updates pendingRestoreTime
    // rather than snapping to 0:00, and loadedmetadata applies the updated seek target.
    const seekEvents = [];
    hydrated.subscribe((ev, val) => { if (ev === 'seek') seekEvents.push(val); });
    hydrated.seek(120);
    assert.strictEqual(hydrated.pendingRestoreTime, 120, 'seek before play updates pendingRestoreTime');
    assert.strictEqual(hydrated.getCurrentTime(), 120, 'getCurrentTime reflects pre-play seek');
    assert.deepStrictEqual(seekEvents, [120], 'seek event emits clamped target time');

    // Seeking to 0 before play clears pendingRestoreTime cleanly.
    hydrated.seek(0);
    assert.strictEqual(hydrated.pendingRestoreTime, null, 'seek(0) clears pendingRestoreTime');
    assert.strictEqual(hydrated.getCurrentTime(), 0);

    // Seek back to 120, then play and verify loadedmetadata applies 120.
    hydrated.seek(120);
    hydrated.setStreamResolver(async () => ({
      success: true,
      data: { audioUrl: 'https://fresh.example.com/rest-1-seek.m4a', provider: 'innertube:visionos' }
    }));
    hydrated.play();
    await new Promise((r) => setTimeout(r, 10));
    currentAudio.duration = 240;
    currentAudio.emit('loadedmetadata');
    assert.strictEqual(currentAudio.currentTime, 120, 'loadedmetadata applies updated pre-play seek');
    assert.strictEqual(hydrated.pendingRestoreTime, null, 'pendingRestoreTime cleared after applying updated seek');

    // Delayed touch hint cancelled by scroll (cancelHint) fires zero resolver calls.
    let hintCalls = 0;
    hydrated.setStreamResolver(async (t) => {
      hintCalls += 1;
      return { success: true, data: { audioUrl: `https://example.com/${t.id}.m4a`, provider: 'test' } };
    });
    hydrated.hintTrack({ id: 'scroll-1', title: 'Scrolled', artist: 'A', requiresFullAudio: true }, { delayMs: 90 });
    hydrated.cancelHint();
    await new Promise((r) => setTimeout(r, 120));
    assert.strictEqual(hintCalls, 0, 'cancelHint stops pending delayed touch hint from resolving');

    // Switching from an uncached resolving track to a cached track clears isResolving to false.
    {
      let releaseSlow;
      localStorageMock.removeItem('siddtify:playback-state');
      const switcher = new AudioPlayerService();
      const cachedTrack = { id: 'cached-1', title: 'Cached', artist: 'A', requiresFullAudio: true };
      switcher.rememberResolution(cachedTrack, {
        audioUrl: 'https://fresh.example.com/cached-1.m4a',
        provider: 'innertube:visionos'
      });
      switcher.setStreamResolver(() => new Promise((resolve) => { releaseSlow = resolve; }));
      const pendingSlow = switcher.playSong({ id: 'slow-resolve', title: 'Slow', artist: 'A', requiresFullAudio: true });
      assert.strictEqual(switcher.isResolving, true, 'isResolving becomes true while slow track resolves');

      await switcher.playSong(cachedTrack);
      assert.strictEqual(switcher.isResolving, false, 'switching to cached track clears isResolving');
      releaseSlow({ success: false, reason: 'aborted' });
      await pendingSlow;
      assert.strictEqual(switcher.isResolving, false, 'stale aborted slow resolution keeps isResolving false');
    }

    // 10. Task 3: playFromQueue sets wantsPlay, draining upNext advances into playlist queue,
    //     and prefetchUpcoming waits for inflight & warms both upNext[0] and next queue track.
    {
      currentAudio = makeFakeAudio();
      const service = new AudioPlayerService();
      service.repeat = 'off';
      const resolvedIds = [];
      service.setStreamResolver(async (t) => {
        resolvedIds.push(t.id);
        return { success: true, data: { audioUrl: `https://example.com/${t.id}.m4a`, provider: 'innertube:visionos' } };
      });
      await service.playSong({ id: 'p0', title: 'P0', artist: 'A', requiresFullAudio: true }, [
        { id: 'p0', title: 'P0', artist: 'A', requiresFullAudio: true },
        { id: 'p1', title: 'P1', artist: 'A', requiresFullAudio: true },
        { id: 'p2', title: 'P2', artist: 'A', requiresFullAudio: true }
      ]);
      service.pause();
      assert.strictEqual(service.wantsPlay, false);

      service.addToQueue({ id: 'q-up-1', title: 'Up1', artist: 'A', requiresFullAudio: true });
      service.playFromQueue(0);
      assert.strictEqual(service.wantsPlay, true, 'playFromQueue must set wantsPlay=true');
      await new Promise((r) => setTimeout(r, 15));
      assert.strictEqual(service.currentTrack.id, 'q-up-1');
      assert.strictEqual(service.getUpNext().length, 0);

      // When q-up-1 ends, advanceAfterEnded must move seamlessly into p1 from the playlist queue.
      service.advanceAfterEnded();
      await new Promise((r) => setTimeout(r, 15));
      assert.strictEqual(service.currentTrack.id, 'p1', 'draining upNext advances into next playlist track');
      assert.ok(currentAudio.playCalls >= 2, 'resumes playback automatically on next playlist track');
    }

    // 10b. Task 3: prefetchUpcoming includes next queue track when upNext has 1 item and retries after inflight finishes.
    {
      currentAudio = makeFakeAudio();
      const service = new AudioPlayerService();
      service.repeat = 'off';
      let releaseFirst;
      const prefetched = [];
      service.setStreamResolver(async (t) => {
        if (t.id === 'busy') {
          return new Promise((r) => { releaseFirst = r; });
        }
        prefetched.push(t.id);
        return { success: true, data: { audioUrl: `https://example.com/${t.id}.m4a`, provider: 'test' } };
      });
      service.queue = [
        { id: 'curr', title: 'Curr', artist: 'A', requiresFullAudio: true },
        { id: 'next-pl', title: 'NextPl', artist: 'A', requiresFullAudio: true }
      ];
      service.currentIndex = 0;
      service.currentTrack = service.queue[0];
      service.upNext = [{ id: 'only-up', title: 'OnlyUp', artist: 'A', requiresFullAudio: true }];

      // Simulate another lookup currently in flight.
      const busyPromise = service.resolveStream({ id: 'busy', title: 'Busy', artist: 'A' }, { background: true });
      service.prefetchUpcoming();
      assert.strictEqual(prefetched.length, 0, 'waits while another lookup is in flight');
      assert.strictEqual(service.prefetchPendingGen, service.loadGeneration, 'tracks prefetchPendingGen instead of dropping');

      releaseFirst({ success: true, data: { audioUrl: 'https://example.com/busy.m4a', provider: 'test' } });
      await busyPromise;
      await new Promise((r) => setTimeout(r, 30));
      assert.deepStrictEqual(
        prefetched,
        ['only-up', 'next-pl'],
        'resumes prefetch after inflight settles and warms upNext[0] plus next playlist track'
      );
    }

    // 11. Task 4: Track with 30s Spotify p.scdn.co fallback retries full audio before degrading to preview,
    //     and foreground resolveStream never inherits an abortable background inflight lookup.
    {
      currentAudio = makeFakeAudio();
      const service = new AudioPlayerService();
      service.repeat = 'off';
      let attempts = 0;
      service.setStreamResolver(async () => {
        attempts += 1;
        if (attempts === 1) {
          return { success: false, reason: 'no-provider-match' };
        }
        return {
          success: true,
          data: { audioUrl: 'https://fresh.example.com/full-song.m4a', provider: 'innertube:visionos', resolvedDuration: 210 }
        };
      });

      const played = await service.playSong({
        id: 'sp-1',
        title: 'Full Song',
        artist: 'Artist',
        duration: 210,
        audioUrl: 'https://p.scdn.co/mp3-preview/sample30s',
        previewOnly: true,
        requiresFullAudio: true
      });
      assert.strictEqual(attempts, 2, 'retries full-audio resolution instead of immediately degrading to 30s preview');
      assert.strictEqual(played.fullLength, true);
      assert.strictEqual(played.previewOnly, false);
      assert.strictEqual(currentAudio._src, 'https://fresh.example.com/full-song.m4a');

      // Foreground resolveStream does not inherit a background inflight lookup.
      let releaseBg;
      let fgCalls = 0;
      service.setStreamResolver(async (t) => {
        if (t.background) {
          return new Promise((r) => { releaseBg = r; });
        }
        fgCalls += 1;
        return { success: true, data: { audioUrl: 'https://fresh.example.com/fg-win.m4a', provider: 'innertube:visionos' } };
      });
      const target = { id: 'fg-vs-bg', title: 'Race', artist: 'A', requiresFullAudio: true };
      const bgPromise = service.resolveStream(target, { background: true });
      const fgResult = await service.resolveStream(target, { background: false });
      assert.strictEqual(fgCalls, 1, 'foreground lookup runs independently of background inflight lookup');
      assert.strictEqual(fgResult.track.audioUrl, 'https://fresh.example.com/fg-win.m4a');
      releaseBg({ success: false, reason: 'aborted' });
      await bgPromise;
    }

    // 12. Major #1 regression: warm audio pipeline (no src detach on pause mid-resolve)
    //     must still resolve Track B on resume instead of playing Track A's src.
    {
      currentAudio = makeFakeAudio();
      const service = new AudioPlayerService();
      service.repeat = 'off';
      let releaseB;
      let bCalls = 0;
      service.setStreamResolver(async (t) => {
        if (t.id === 'track-a') {
          return { success: true, data: { audioUrl: 'https://example.com/track-a.m4a', provider: 'test' } };
        }
        bCalls += 1;
        if (bCalls === 1) {
          return new Promise((resolve) => { releaseB = resolve; });
        }
        return { success: true, data: { audioUrl: 'https://example.com/track-b.m4a', provider: 'test' } };
      });

      const trackA = { id: 'track-a', title: 'Track A', artist: 'A', duration: 200, requiresFullAudio: true };
      const trackB = { id: 'track-b', title: 'Track B', artist: 'B', duration: 180, requiresFullAudio: true };
      await service.playSong(trackA, [trackA, trackB]);
      currentAudio.duration = 200;
      currentAudio.currentTime = 45;
      assert.strictEqual(service.getCurrentTime(), 45);

      // Select uncached Track B and pause mid-resolve (Track A's src stays warm in <audio>).
      const playCallsAfterA = currentAudio.playCalls;
      const firstBPromise = service.playSong(trackB, [trackA, trackB]);
      assert.strictEqual(currentAudio._src, 'https://example.com/track-a.m4a', 'audio src stays warm during transition');
      assert.strictEqual(service.getCurrentTime(), 0, 'getCurrentTime returns 0 while Track B is unresolved');
      service.pause();

      // Resume: must resolve Track B rather than calling play() on Track A's warm src.
      service.play();
      assert.strictEqual(service.isResolving, true, 'play() enters resolution for unresolved Track B');
      assert.strictEqual(currentAudio.playCalls, playCallsAfterA, 'play() must NOT call audio.play() on Track A warm src');
      releaseB({ success: true, data: { audioUrl: 'https://example.com/track-b.m4a', provider: 'test' } });
      await firstBPromise;
      await new Promise((r) => setTimeout(r, 15));
      assert.strictEqual(currentAudio._src, 'https://example.com/track-b.m4a', 'resuming loads Track B, not Track A');
      assert.strictEqual(currentAudio.playCalls, playCallsAfterA + 1, 'audio.play() fires once Track B finishes resolving');
    }

    // 13. Major #2 regression: double failure on track with 30s fallback degrades to previewOnly,
    //     and seeking past 30s triggers full-audio retry while preserving pendingRestoreTime.
    {
      currentAudio = makeFakeAudio();
      const service = new AudioPlayerService();
      service.repeat = 'off';
      let calls = 0;
      service.setStreamResolver(async () => {
        calls += 1;
        if (calls <= 2) {
          return { success: false, reason: 'no-provider-match' };
        }
        return {
          success: true,
          data: { audioUrl: 'https://fresh.example.com/upgraded-full.m4a', provider: 'innertube:visionos', resolvedDuration: 210 }
        };
      });

      const spTrack = {
        id: 'sp-fallback',
        title: 'Fallback Song',
        artist: 'Artist',
        duration: 210,
        audioUrl: 'https://p.scdn.co/mp3-preview/sample30s',
        previewOnly: true,
        requiresFullAudio: true
      };
      const loaded = await service.playSong(spTrack);
      assert.strictEqual(calls, 2, 'attempts full-audio twice before degrading to 30s preview');
      assert.strictEqual(loaded.previewOnly, true, 'degrades cleanly to previewOnly after double failure');
      assert.strictEqual(currentAudio._src, 'https://p.scdn.co/mp3-preview/sample30s');

      // Seeking past 30s preview duration retries full audio and preserves target 120s seek.
      currentAudio.duration = 30;
      service.seek(120);
      assert.strictEqual(service.pendingRestoreTime, 120, 'seek past preview duration saves pendingRestoreTime=120');
      await new Promise((r) => setTimeout(r, 15));
      assert.strictEqual(calls, 3, 'seek past preview duration triggers full-audio retry');
      assert.strictEqual(currentAudio._src, 'https://fresh.example.com/upgraded-full.m4a');
      currentAudio.duration = 210;
      currentAudio.emit('loadedmetadata');
      assert.strictEqual(currentAudio.currentTime, 120, 'loadedmetadata applies preserved 120s seek on upgraded full stream');
      assert.strictEqual(service.pendingRestoreTime, null);
    }

    // 9d. Search history deduplication and whitespace guard.
    clearSearchHistory();
    assert.deepStrictEqual(rememberSearch('   '), []);
    assert.deepStrictEqual(rememberSearch('Radiohead'), ['Radiohead']);
    assert.deepStrictEqual(rememberSearch('Coldplay'), ['Coldplay', 'Radiohead']);
    assert.deepStrictEqual(rememberSearch('  radiohead  '), ['radiohead', 'Coldplay']);
    assert.deepStrictEqual(readSearchHistory(), ['radiohead', 'Coldplay']);
    clearSearchHistory();
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevAudio === undefined) delete globalThis.Audio;
    else globalThis.Audio = prevAudio;
  }
}

console.log('Shuffle checks passed.');
