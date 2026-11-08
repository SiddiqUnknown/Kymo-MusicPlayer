// Checks the shuffle rules: the order survives a track being inserted, the
// songs that have been heard do not come back in the same cycle, and a
// shuffled queue ends when repeat is off.
//
// Run: node scripts/verify-shuffle.mjs

import assert from 'node:assert/strict';

import { AudioPlayerService } from '../src/services/audioPlayer.js';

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

  service.advanceAfterEnded();
  assert.notStrictEqual(service.currentIndex, service.queue.length - 1,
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

console.log('Shuffle checks passed.');
