// Checks the shuffle rules: the order survives a track being inserted, the
// songs that have been heard do not come back in the same cycle, and a
// shuffled queue ends when repeat is off.
//
// Run: node scripts/verify-shuffle.mjs

import assert from 'node:assert/strict';

import { AudioPlayerService } from '../src/services/audioPlayer.js';
import { addSongToPlaylist } from '../src/services/library.js';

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

console.log('Shuffle checks passed.');
