// Checks per-song download progress state transitions and immutability.
//
// Run: node scripts/verify-download-progress.mjs

import assert from 'node:assert/strict';

import {
  applyOfflineProgressEvent,
  createBatchDownloadStates
} from '../src/services/downloadProgress.js';

// Empty / invalid batches produce an empty map.
assert.deepStrictEqual(createBatchDownloadStates([]), {});
assert.deepStrictEqual(createBatchDownloadStates(null), {});
assert.deepStrictEqual(createBatchDownloadStates(['', null, 123]), {});

// Single-track download starts in downloading state at 0%.
{
  const single = createBatchDownloadStates(['yt:abc123']);
  assert.deepStrictEqual(single, {
    'yt:abc123': { percent: 0, status: 'downloading' }
  });
}

// Playlist batch marks the first track downloading and remaining tracks queued,
// skipping duplicates and invalid ids.
{
  const batch = createBatchDownloadStates(['yt:1', 'yt:2', 'yt:1', '', 'yt:3']);
  assert.deepStrictEqual(batch, {
    'yt:1': { percent: 0, status: 'downloading' },
    'yt:2': { percent: 0, status: 'queued' },
    'yt:3': { percent: 0, status: 'queued' }
  });

  // Downloading progress updates only the targeted song without mutating prev.
  const prevSnapshot = structuredClone(batch);
  const step1 = applyOfflineProgressEvent(batch, {
    trackId: 'yt:1',
    percent: 42.6,
    status: 'downloading'
  });
  assert.deepStrictEqual(batch, prevSnapshot, 'previous state must not be mutated');
  assert.deepStrictEqual(step1, {
    'yt:1': { percent: 43, status: 'downloading' },
    'yt:2': { percent: 0, status: 'queued' },
    'yt:3': { percent: 0, status: 'queued' }
  });

  // Repeated identical event preserves object reference to avoid extra re-renders.
  const step1Same = applyOfflineProgressEvent(step1, {
    trackId: 'yt:1',
    percent: 43,
    status: 'downloading'
  });
  assert.strictEqual(step1Same, step1);

  // Clamping out-of-range and NaN percents.
  const clampedHigh = applyOfflineProgressEvent(step1, {
    trackId: 'yt:1',
    percent: 150,
    status: 'downloading'
  });
  assert.strictEqual(clampedHigh['yt:1'].percent, 99);

  const clampedLow = applyOfflineProgressEvent(clampedHigh, {
    trackId: 'yt:1',
    percent: -12,
    status: 'downloading'
  });
  assert.strictEqual(clampedLow['yt:1'].percent, 0);

  const clampedNaN = applyOfflineProgressEvent(clampedHigh, {
    trackId: 'yt:1',
    percent: Number.NaN,
    status: 'downloading'
  });
  assert.strictEqual(clampedNaN['yt:1'].percent, 0);

  // Done removes the completed track while preserving queued peers.
  const afterDone = applyOfflineProgressEvent(clampedHigh, {
    trackId: 'yt:1',
    percent: 100,
    status: 'done'
  });
  assert.deepStrictEqual(afterDone, {
    'yt:2': { percent: 0, status: 'queued' },
    'yt:3': { percent: 0, status: 'queued' }
  });

  // Queued track advances to downloading when its progress starts.
  const track2Downloading = applyOfflineProgressEvent(afterDone, {
    trackId: 'yt:2',
    percent: 5,
    status: 'downloading'
  });
  assert.deepStrictEqual(track2Downloading, {
    'yt:2': { percent: 5, status: 'downloading' },
    'yt:3': { percent: 0, status: 'queued' }
  });

  // Failed removes the failed track immediately.
  const afterFailed = applyOfflineProgressEvent(track2Downloading, {
    trackId: 'yt:2',
    percent: 0,
    status: 'failed'
  });
  assert.deepStrictEqual(afterFailed, {
    'yt:3': { percent: 0, status: 'queued' }
  });

  // Done/failed for a track not present returns prev unchanged.
  assert.strictEqual(
    applyOfflineProgressEvent(afterFailed, { trackId: 'yt:missing', percent: 100, status: 'done' }),
    afterFailed
  );
  assert.strictEqual(
    applyOfflineProgressEvent(afterFailed, { trackId: 'yt:missing', percent: 0, status: 'failed' }),
    afterFailed
  );

  // Unknown or malformed events are safely ignored.
  assert.strictEqual(applyOfflineProgressEvent(afterFailed, null), afterFailed);
  assert.strictEqual(applyOfflineProgressEvent(afterFailed, {}), afterFailed);
  assert.strictEqual(
    applyOfflineProgressEvent(afterFailed, { trackId: 42, percent: 10, status: 'downloading' }),
    afterFailed
  );
  assert.strictEqual(
    applyOfflineProgressEvent(afterFailed, { trackId: 'yt:3', percent: 10, status: 'unknown' }),
    afterFailed
  );
}

console.log('verify-download-progress: ok');
