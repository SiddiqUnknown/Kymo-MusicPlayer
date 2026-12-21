// Checks mobile/WebView playback recovery paths in AudioPlayerService:
// - NotSupportedError on play() triggers handleMediaError + <audio> reset + force re-resolve
// - NotAllowedError pauses cleanly without burning retries or skipping
// - resetAudioElement() isolates events from discarded <audio> elements
// - setQueue() resets consecutiveFailures
//
// Run: node scripts/verify-playback-recovery.mjs

import assert from 'node:assert/strict';
import { mock } from 'node:test';

import { AudioPlayerService } from '../src/services/audioPlayer.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const makeAudioFactory = (onCreate) => {
  const created = [];
  const FakeAudio = function FakeAudio() {
    const listeners = {};
    const instance = {
      id: created.length + 1,
      preload: '',
      volume: 1,
      duration: 200,
      currentTime: 0,
      paused: true,
      ended: false,
      _src: '',
      playCalls: 0,
      pauseCalls: 0,
      loadCalls: 0,
      removeSrcCalls: 0,
      playImpl: null,
      set src(v) { this._src = v; },
      get src() { return this._src; },
      getAttribute(name) { return name === 'src' ? (this._src || null) : null; },
      removeAttribute(name) {
        if (name === 'src') {
          this.removeSrcCalls += 1;
          this._src = '';
        }
      },
      load() {
        this.loadCalls += 1;
        this.currentTime = 0;
        this.ended = false;
      },
      pause() {
        this.paused = true;
        this.pauseCalls += 1;
        listeners.pause?.();
      },
      play() {
        this.paused = false;
        this.playCalls += 1;
        if (typeof this.playImpl === 'function') {
          return this.playImpl(this);
        }
        listeners.play?.();
        return Promise.resolve();
      },
      addEventListener(ev, fn) { listeners[ev] = fn; },
      emit(ev) { listeners[ev]?.(); }
    };
    created.push(instance);
    if (typeof onCreate === 'function') onCreate(instance);
    return instance;
  };
  return { FakeAudio, created };
};

const prevWindow = globalThis.window;
const prevAudio = globalThis.Audio;

try {
  // 1. NotSupportedError triggers handleMediaError, resets <audio>, evicts cache, and force re-resolves.
  {
    const { FakeAudio, created } = makeAudioFactory((inst) => {
      if (inst.id === 1) {
        inst.playImpl = () => Promise.reject(Object.assign(new Error('Format error'), { name: 'NotSupportedError' }));
      }
    });
    globalThis.window = {};
    globalThis.Audio = FakeAudio;

    const resolveCalls = [];
    const service = new AudioPlayerService();
    service.repeat = 'off';
    service.setStreamResolver(async (t) => {
      resolveCalls.push({ id: t.id, force: Boolean(t.force) });
      return {
        success: true,
        data: {
          audioUrl: `https://example.com/${t.id}-v${resolveCalls.length}.m4a`,
          provider: 'innertube:visionos'
        }
      };
    });

    await service.playSong({ id: 'recover-1', title: 'Recover', artist: 'Artist', requiresFullAudio: true });
    // Wait past the 200ms single play() retry so NotSupportedError exhausts play retries and invokes handleMediaError.
    await wait(260);

    assert.strictEqual(created.length, 2, 'handleMediaError creates a fresh Audio element');
    assert.strictEqual(service.audio, created[1], 'service switches to the fresh Audio element');
    assert.deepStrictEqual(
      resolveCalls,
      [
        { id: 'recover-1', force: false },
        { id: 'recover-1', force: true }
      ],
      'NotSupportedError triggers forced re-resolution'
    );
    assert.strictEqual(created[1]._src, 'https://example.com/recover-1-v2.m4a', 'fresh element loads re-resolved URL');
    assert.strictEqual(created[1].playCalls, 1, 'fresh element resumes playback automatically');
    assert.strictEqual(service.isPlaying, true, 'playback recovers to playing state');
  }

  // 2. NotAllowedError pauses cleanly without burning retries, resetting audio, or skipping.
  {
    const { FakeAudio, created } = makeAudioFactory((inst) => {
      inst.playImpl = () => Promise.reject(Object.assign(new Error('Autoplay blocked'), { name: 'NotAllowedError' }));
    });
    globalThis.window = {};
    globalThis.Audio = FakeAudio;

    const resolveCalls = [];
    const events = [];
    const service = new AudioPlayerService();
    service.repeat = 'off';
    service.subscribe((ev) => events.push(ev));
    service.setStreamResolver(async (t) => {
      resolveCalls.push({ id: t.id, force: Boolean(t.force), background: Boolean(t.background) });
      return {
        success: true,
        data: { audioUrl: `https://example.com/${t.id}.m4a`, provider: 'innertube:visionos' }
      };
    });

    const queue = [
      { id: 'auto-1', title: 'One', artist: 'A', requiresFullAudio: true },
      { id: 'auto-2', title: 'Two', artist: 'B', requiresFullAudio: true }
    ];
    await service.playSong(queue[0], queue);
    await wait(50);

    assert.strictEqual(service.isPlaying, false, 'NotAllowedError leaves player paused');
    assert.strictEqual(service.wantsPlay, false, 'NotAllowedError clears wantsPlay');
    assert.strictEqual(service.currentTrack.id, 'auto-1', 'NotAllowedError does not skip to next track');
    assert.deepStrictEqual(
      resolveCalls.filter((c) => !c.background),
      [{ id: 'auto-1', force: false, background: false }],
      'NotAllowedError does not force re-resolve'
    );
    assert.strictEqual(created.length, 1, 'NotAllowedError does not recreate Audio element');
    assert.strictEqual(service.loadFailures.size, 0, 'NotAllowedError does not burn track retry budget');
    assert.ok(events.includes('pause'), 'NotAllowedError emits pause notification');
    service.cancelPrefetch();
  }

  // 3. resetAudioElement() isolates events from discarded elements and handles mock-only mode safely.
  {
    const { FakeAudio, created } = makeAudioFactory();
    globalThis.window = {};
    globalThis.Audio = FakeAudio;

    const events = [];
    let resolveCount = 0;
    const service = new AudioPlayerService();
    service.repeat = 'off';
    service.subscribe((ev) => events.push(ev));
    service.setStreamResolver(async (t) => {
      resolveCount += 1;
      return {
        success: true,
        data: { audioUrl: `https://example.com/${t.id}-${resolveCount}.m4a`, provider: 'test' }
      };
    });

    await service.playSong({ id: 'iso-1', title: 'Iso', artist: 'A', requiresFullAudio: true });
    const oldElement = created[0];
    events.length = 0;

    service.resetAudioElement();
    assert.strictEqual(created.length, 2, 'resetAudioElement replaces audio element');
    assert.strictEqual(service.loadedTrackKey, null, 'resetAudioElement clears loadedTrackKey');
    assert.strictEqual(events.length, 0, 'teardown pause on old element does not emit pause event');

    // Firing stale events on the discarded element must be completely ignored.
    oldElement._src = 'https://example.com/iso-1-1.m4a';
    oldElement.emit('error');
    oldElement.emit('ended');
    oldElement.emit('pause');
    oldElement.emit('timeupdate');
    oldElement.emit('loadedmetadata');
    await wait(15);

    assert.strictEqual(events.length, 0, 'all events from discarded audio element are ignored');
    assert.strictEqual(resolveCount, 1, 'error on discarded element does not trigger re-resolve');

    // Verify resetAudioElement works safely when global Audio is unavailable (Node mock injection).
    delete globalThis.Audio;
    const mockOnly = {
      paused: false,
      removed: false,
      pause() { this.paused = true; },
      removeAttribute(name) { if (name === 'src') this.removed = true; }
    };
    service.audio = mockOnly;
    service.loadedTrackKey = 'id:iso-1';
    service.resetAudioElement();
    assert.strictEqual(service.audio, mockOnly, 'keeps injected mock audio when Audio constructor is absent');
    assert.strictEqual(service.loadedTrackKey, null, 'clears loadedTrackKey in mock-only mode');
    assert.strictEqual(mockOnly.paused, true);
    assert.strictEqual(mockOnly.removed, true);
  }

  // 4. setQueue resets consecutiveFailures and loadTrack avoids redundant src detach load().
  {
    const { FakeAudio, created } = makeAudioFactory();
    globalThis.window = {};
    globalThis.Audio = FakeAudio;

    const service = new AudioPlayerService();
    service.consecutiveFailures = 3;
    service.setQueue([{ id: 'q1', title: 'Q1', artist: 'A', audioUrl: 'https://example.com/q1.m4a', fullLength: true }], 0);
    assert.strictEqual(service.consecutiveFailures, 0, 'setQueue resets consecutiveFailures');

    const active = created[0];
    assert.strictEqual(active.loadCalls, 1, 'initial loadTrack calls load() once');
    assert.strictEqual(active.removeSrcCalls, 0, 'loadTrack does not removeAttribute(src) before swapping src');

    service.loadTrack({ id: 'q2', title: 'Q2', artist: 'A', audioUrl: 'https://example.com/q2.m4a', fullLength: true });
    assert.strictEqual(active.loadCalls, 2, 'switching tracks calls load() once per track without redundant empty detach');
    assert.strictEqual(active.removeSrcCalls, 0, 'switching tracks does not detach src before setting new src');
  }

  // 5. Stale <audio> error carrying Track A's src while Track B (audioUrl: undefined) is resolving
  //    must NOT abort Track B's resolve, burn loadFailures, emit 'error', or trigger a forced retry.
  {
    const { FakeAudio, created } = makeAudioFactory();
    globalThis.window = {};
    globalThis.Audio = FakeAudio;

    const events = [];
    const resolveCalls = [];
    let releaseTrackB;
    const service = new AudioPlayerService();
    service.repeat = 'off';
    service.subscribe((ev) => events.push(ev));
    service.setStreamResolver(async (t) => {
      resolveCalls.push({ id: t.id, force: Boolean(t.force) });
      if (t.id === 'stale-a') {
        return {
          success: true,
          data: { audioUrl: 'https://example.com/stale-a.m4a', provider: 'innertube:visionos' }
        };
      }
      return new Promise((resolve) => { releaseTrackB = resolve; });
    });

    const trackA = { id: 'stale-a', title: 'Track A', artist: 'A', requiresFullAudio: true };
    const trackB = { id: 'resolving-b', title: 'Track B', artist: 'B', requiresFullAudio: true };
    await service.playSong(trackA, [trackA, trackB]);
    assert.strictEqual(created[0]._src, 'https://example.com/stale-a.m4a');

    events.length = 0;
    const trackBPromise = service.playSong(trackB, [trackA, trackB]);
    assert.strictEqual(service.isResolving, true, 'Track B is currently resolving');
    assert.strictEqual(service.currentTrack.id, 'resolving-b');
    assert.strictEqual(service.currentTrack.audioUrl, undefined);
    assert.strictEqual(created[0]._src, 'https://example.com/stale-a.m4a', 'audio still holds warm Track A src while resolving B');

    // Emit stale media error from Track A while Track B is resolving.
    created[0].emit('error');
    await wait(10);

    assert.strictEqual(service.isResolving, true, 'stale Track A error must not abort Track B resolve');
    assert.strictEqual(service.loadFailures.size, 0, 'stale Track A error must not burn Track B loadFailures');
    assert.ok(!events.includes('error'), 'stale Track A error must not emit UI error event');
    assert.strictEqual(created.length, 1, 'stale Track A error must not reset audio element mid-resolve');
    assert.deepStrictEqual(
      resolveCalls,
      [
        { id: 'stale-a', force: false },
        { id: 'resolving-b', force: false }
      ],
      'stale Track A error must not trigger force:true retry on Track B'
    );

    releaseTrackB({
      success: true,
      data: { audioUrl: 'https://example.com/resolving-b.m4a', provider: 'innertube:visionos' }
    });
    const loadedB = await trackBPromise;
    assert.strictEqual(loadedB.id, 'resolving-b', 'Track B finishes resolving cleanly');
    assert.strictEqual(created[0]._src, 'https://example.com/resolving-b.m4a');
    assert.strictEqual(service.isPlaying, true);
  }

  // 6. The queue changes underneath an in-flight resolve without bumping
  //    loadGeneration (state restore / in-place queue rewrite). The stale load
  //    must drop its result and must not leave isResolving stuck true, or the
  //    play/pause toggle stays dead for the rest of the session.
  {
    const { FakeAudio, created } = makeAudioFactory();
    globalThis.window = {};
    globalThis.Audio = FakeAudio;

    let releaseResolve;
    const service = new AudioPlayerService();
    service.repeat = 'off';
    service.setStreamResolver(async (t) => {
      if (t.id === 'race-a') {
        return new Promise((resolve) => { releaseResolve = resolve; });
      }
      return {
        success: true,
        data: { audioUrl: `https://example.com/${t.id}.m4a`, provider: 'test' }
      };
    });

    const trackA = { id: 'race-a', title: 'Race A', artist: 'A', requiresFullAudio: true };
    const trackB = { id: 'race-b', title: 'Race B', artist: 'B', audioUrl: 'https://example.com/race-b.m4a', fullLength: true };
    const loadPromise = service.playSong(trackA, [trackA]);
    assert.strictEqual(service.isResolving, true, 'Track A is resolving');

    // Same generation, different selection: Track A was replaced in place.
    service.queue = [trackB];
    service.currentIndex = 0;

    releaseResolve({
      success: true,
      data: { audioUrl: 'https://example.com/race-a.m4a', provider: 'test' }
    });
    const loadedA = await loadPromise;
    await wait(10);

    assert.strictEqual(loadedA, null, 'a resolution for a replaced queue entry is dropped');
    assert.strictEqual(service.isResolving, false, 'isResolving is cleared when the queue moved on');
    assert.strictEqual(created[0]._src, '', 'the stale resolution is not loaded into <audio>');
  }
} finally {
  if (prevWindow === undefined) delete globalThis.window;
  else globalThis.window = prevWindow;
  if (prevAudio === undefined) delete globalThis.Audio;
  else globalThis.Audio = prevAudio;
}

// Exercise the Android player through natural queue transitions. Virtual time
// also lets the native heartbeat run before a throttled WebView timer fires.
const prevDocument = globalThis.document;
const flush = () => new Promise(resolve => setImmediate(resolve));
const advance = async ms => {
  mock.timers.tick(ms);
  await flush();
};
const queue = ['A', 'B', 'C'].map(id => ({ id, title: id, duration: 200, requiresFullAudio: true }));
let onVisibilityChange;
async function transition(fault, { offline = false, cached = true } = {}) {
  const plays = [];
  const requests = [];
  const events = [];
  globalThis.window = { SiddtifyAndroidMedia: { canRecoverPlayback: () => true } };
  globalThis.document = {
    hidden: true,
    visibilityState: 'hidden',
    addEventListener(event, callback) {
      if (event === 'visibilitychange') onVisibilityChange = callback;
    }
  };
  const { FakeAudio } = makeAudioFactory(audio => {
    audio.playImpl = () => {
      const id = audio.src.split('/').pop();
      plays.push(id);
      audio.emit('play');
      if (id === 'B' && (plays.length === 2 || fault === 'persistent')) {
        if (fault === 'abort') {
          audio.pause();
          return Promise.reject(new DOMException('Interrupted', 'AbortError'));
        }
        if (fault === 'pause') audio.pause();
        if (fault === 'persistent') audio.emit('playing');
        audio.readyState = 1;
        audio.emit('waiting');
        audio.emit('stalled');
        return new Promise(() => {});
      }
      audio.emit('loadedmetadata');
      audio.emit('playing');
      audio.currentTime += 1;
      audio.emit('timeupdate');
      return Promise.resolve();
    };
  });
  globalThis.Audio = FakeAudio;
  const service = new AudioPlayerService();
  service.subscribe(event => events.push(event));
  service.setStreamResolver(async track => {
    requests.push(track);
    if (track.background && !cached) return { success: false, reason: 'aborted' };
    return { success: true, data: { audioUrl: 'https://example.com/' + track.id } };
  });
  if (offline) {
    service.setOfflineTracks(queue.map(({ id }) => ({ id, url: 'siddtify-offline://localhost/track/' + id })));
  }
  await service.playSong(queue[0], queue);
  await flush();
  events.length = 0;
  service.audio.currentTime = 200;
  service.audio.ended = true;
  service.audio.pause();
  service.audio.emit('ended');
  await flush();
  assert.deepEqual(plays, ['A', 'B']);
  assert.ok(events.includes('buffering'));
  assert.equal(service.isPlaying, false);
  assert.equal(service.wantsPlay, true);
  return { service, plays, requests };
}

mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1800000000000 });
try {
  for (const options of [{}, { cached: false }, { offline: true }]) {
    for (const fault of ['abort', 'stall', 'pause']) {
      const { service, plays, requests } = await transition(fault, options);
      await advance(fault === 'abort' ? 200 : 12000);
      assert.deepEqual(plays, ['A', 'B', 'B'], 'resume B without skipping');
      assert.equal(service.isPlaying, true);
      assert.equal(service.currentIndex, 1);
      assert.equal(service.getCurrentTime(), 1);
      if (options.offline) assert.equal(requests.length, 0);
      service.pause();
    }
  }
  {
    const { service, plays } = await transition('stall');
    service.audio.currentTime = 34;
    service.audio.emit('timeupdate');
    service.audio.emit('waiting');
    await advance(11000);
    service.audio.emit('stalled');
    assert.deepEqual(plays, ['A', 'B']);
    await advance(1000);
    assert.equal(service.getCurrentTime(), 35, 'mid-song recovery resumes at last position');
    service.audio.currentTime = 47;
    await advance(12000);
    assert.deepEqual(plays, ['A', 'B', 'B'], 'advancing media clock needs no timeupdate event');
    service.pause();
  }
  for (const trigger of ['native', 'visible']) {
    const { service, plays } = await transition('stall');
    mock.timers.setTime(Date.now() + 15000);
    if (trigger === 'visible') {
      globalThis.document.visibilityState = 'visible';
      globalThis.document.hidden = false;
      onVisibilityChange();
    } else {
      service.checkPlayback();
    }
    await advance(0);
    assert.deepEqual(plays, ['A', 'B', 'B'], 'only one restart after throttling');
    service.pause();
  }
  {
    const { service, plays, requests } = await transition('persistent');
    for (let i = 0; i < 3; i++) await advance(12000);
    assert.deepEqual(plays, ['A', 'B', 'B', 'B', 'C'], 'bounded retries despite playing without progress');
    assert.equal(requests.filter(t => t.id === 'B' && t.force).length, 1);
    service.pause();
  }
  {
    const { service, plays } = await transition('abort');
    service.pause();
    await advance(60000);
    service.checkPlayback();
    assert.deepEqual(plays, ['A', 'B'], 'manual pause cancels retry and watchdog');
    service.togglePlay();
    await flush();
    assert.equal(service.isPlaying, true, 'one tap resumes');
    service.pause();
  }
  {
    const { service, plays } = await transition('pause');
    service.togglePlay();
    await flush();
    assert.deepEqual(plays, ['A', 'B', 'B'], 'one tap resumes an unexpected WebView pause immediately');
    assert.equal(service.isPlaying, true);
    service.pause();
  }
  {
    const { service, plays } = await transition('pause');
    globalThis.window.SiddtifyAndroidMedia.canRecoverPlayback = () => false;
    await advance(12000);
    assert.deepEqual(plays, ['A', 'B'], 'respect audio interruption');
    assert.equal(service.wantsPlay, false);
  }
  {
    const { service, plays } = await transition('abort');
    service.next();
    await flush();
    await advance(500);
    assert.deepEqual(plays, ['A', 'B', 'C'], 'old abort retry cannot restart another song');
    service.pause();
  }
} finally {
  mock.timers.reset();
  if (prevDocument === undefined) delete globalThis.document;
  else globalThis.document = prevDocument;
  if (prevWindow === undefined) delete globalThis.window;
  else globalThis.window = prevWindow;
  if (prevAudio === undefined) delete globalThis.Audio;
  else globalThis.Audio = prevAudio;
}

console.log('Playback recovery checks passed.');
