// Checks the Android media patch: it writes the right files exactly once, and
// the generated Kotlin keeps the contracts that fix three field crashes:
// - FOREGROUND_SERVICE_DID_NOT_START_IN_TIME from repeated startForegroundService()
// - album art that never retries after one failed download
// - a zombie foreground notification when the WebView is already gone
// - a back-press callback arriving after the Activity is destroyed
//
// Run: node scripts/verify-android-media.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  MAIN_ACTIVITY_KT,
  MEDIA_PLAYBACK_SERVICE_KT,
  patchAndroidMediaProject,
  patchBuildGradleKts,
  SIDDTIFY_MEDIA_BRIDGE_KT
} from './patch-android-media.mjs';

const GRADLE = `plugins {
    id("com.android.application")
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
}
`;

const sliceBetween = (source, start, end) => {
  const from = source.indexOf(start);
  assert.notStrictEqual(from, -1, `generated Kotlin is missing: ${start}`);
  const to = source.indexOf(end, from);
  assert.notStrictEqual(to, -1, `generated Kotlin is missing: ${end}`);
  return source.slice(from, to);
};

// build.gradle.kts: add the media dependency once, keep the rest untouched.
const patchedGradle = patchBuildGradleKts(GRADLE);
assert.ok(
  patchedGradle.includes('implementation("androidx.media:media:1.7.0")'),
  'patchBuildGradleKts adds androidx.media'
);
assert.ok(
  patchedGradle.includes('implementation("androidx.core:core-ktx:1.13.1")'),
  'patchBuildGradleKts keeps existing dependencies'
);
assert.strictEqual(patchBuildGradleKts(patchedGradle), patchedGradle, 'gradle patch is idempotent');
assert.throws(() => patchBuildGradleKts('plugins { }'), /dependencies/, 'gradle without dependencies throws');
assert.throws(() => patchBuildGradleKts(null), /Invalid build\.gradle\.kts/, 'non-string gradle throws');

// Project patch: writes every generated file, then reports nothing to do.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kymo-android-media-'));
try {
  const appDir = path.join(root, 'app');
  const kotlinDir = path.join(appDir, 'src', 'main', 'java', 'com', 'siddtify', 'app');
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(path.join(appDir, 'build.gradle.kts'), GRADLE, 'utf8');

  const first = patchAndroidMediaProject(root);
  assert.deepStrictEqual(
    [first.gradleChanged, first.proguardChanged, first.serviceChanged, first.bridgeChanged, first.activityChanged],
    [true, true, true, true, true],
    'first patch writes every file'
  );

  const second = patchAndroidMediaProject(root);
  assert.deepStrictEqual(
    [second.gradleChanged, second.proguardChanged, second.serviceChanged, second.bridgeChanged, second.activityChanged],
    [false, false, false, false, false],
    'second patch rewrites nothing'
  );

  assert.strictEqual(
    fs.readFileSync(path.join(kotlinDir, 'MediaPlaybackService.kt'), 'utf8'),
    MEDIA_PLAYBACK_SERVICE_KT,
    'MediaPlaybackService.kt on disk matches the template'
  );
  assert.strictEqual(
    fs.readFileSync(path.join(kotlinDir, 'SiddtifyMediaBridge.kt'), 'utf8'),
    SIDDTIFY_MEDIA_BRIDGE_KT,
    'SiddtifyMediaBridge.kt on disk matches the template'
  );
  assert.strictEqual(
    fs.readFileSync(path.join(kotlinDir, 'MainActivity.kt'), 'utf8'),
    MAIN_ACTIVITY_KT,
    'MainActivity.kt on disk matches the template'
  );
  assert.ok(fs.existsSync(path.join(appDir, 'proguard-media.pro')), 'proguard rules are written');

  assert.throws(
    () => patchAndroidMediaProject(path.join(root, 'nowhere')),
    /build\.gradle\.kts not found/,
    'missing android project throws'
  );
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

// The foreground flag belongs to the companion so the bridge can read it, and
// every place that changes the foreground state keeps it in sync.
const companion = MEDIA_PLAYBACK_SERVICE_KT.slice(
  MEDIA_PLAYBACK_SERVICE_KT.indexOf('companion object')
);
assert.match(companion, /var isInForeground: Boolean = false/, 'isInForeground lives in the companion');
assert.doesNotMatch(
  MEDIA_PLAYBACK_SERVICE_KT,
  /private var isInForeground/,
  'no per-instance isInForeground shadow of the companion flag'
);

const foregroundOn = sliceBetween(
  MEDIA_PLAYBACK_SERVICE_KT,
  'private fun startForegroundSafe',
  'private fun notifySafe'
);
assert.match(foregroundOn, /isInForeground = true/, 'startForegroundSafe records success');

const foregroundOff = [
  ['private fun stopPlaybackService', 'private fun acquireWakeLock'],
  ['private val detachForegroundRunnable', 'private val noisyReceiver'],
  ['override fun onDestroy', 'private fun handleUpdate']
];
for (const [start, end] of foregroundOff) {
  assert.match(
    sliceBetween(MEDIA_PLAYBACK_SERVICE_KT, start, end),
    /isInForeground = false/,
    `${start} clears the foreground flag`
  );
}

// Media-button intents with no WebView must satisfy the FGS contract and then
// tear themselves down instead of leaving a notification nobody owns.
const onStartCommand = sliceBetween(
  MEDIA_PLAYBACK_SERVICE_KT,
  'override fun onStartCommand',
  'override fun onTaskRemoved'
);
assert.match(onStartCommand, /ACTION_PLAY_PAUSE, ACTION_NEXT, ACTION_PREV ->/);
// Skip the earlier `intent == null` branch, which has its own WebView guard.
const mediaButtons = onStartCommand.slice(
  onStartCommand.indexOf('ACTION_PLAY_PAUSE, ACTION_NEXT, ACTION_PREV ->')
);
const guardStart = mediaButtons.indexOf('webViewRef?.get() == null');
assert.ok(guardStart !== -1, 'media button intents guard against a missing WebView');
const guarded = mediaButtons.slice(guardStart, guardStart + 600);
const promote = guarded.indexOf('startForegroundSafe(buildNotification(false))');
const teardown = guarded.indexOf('stopPlaybackService()');
const notSticky = guarded.indexOf('return START_NOT_STICKY');
assert.ok(promote !== -1 && promote < teardown && teardown < notSticky, 'promote, then stop, then START_NOT_STICKY');

// Artwork retries after a failed fetch instead of being locked out by the
// "URL unchanged" check.
const handleUpdate = sliceBetween(
  MEDIA_PLAYBACK_SERVICE_KT,
  'private fun handleUpdate',
  'private fun updateMediaSession'
);
assert.match(handleUpdate, /currentCoverUrl = coverUrl/, 'handleUpdate records the cover URL');
assert.match(handleUpdate, /getBooleanExtra\(EXTRA_BUFFERING, false\)/);
assert.match(handleUpdate, /if \(playing\) \{\s*mainHandler.postDelayed\(playbackCheck, PLAYBACK_CHECK_MS\)/);
assert.match(MEDIA_PLAYBACK_SERVICE_KT, /dispatchActionToWebView\("check"\)/);
assert.match(MEDIA_PLAYBACK_SERVICE_KT, /buffering -> PlaybackStateCompat.STATE_BUFFERING/);
assert.match(MEDIA_PLAYBACK_SERVICE_KT, /if \(playing && !buffering\) 1\.0f else 0\.0f/);
for (const [start, end] of [foregroundOff[0], foregroundOff[2], ['private fun handleUpdate', 'private fun updateMediaSession']]) {
  assert.match(sliceBetween(MEDIA_PLAYBACK_SERVICE_KT, start, end), /removeCallbacks\(playbackCheck\)/);
}
assert.doesNotMatch(
  handleUpdate,
  /if \(coverUrl != currentCoverUrl\)/,
  'artwork fetch is not gated on the URL having changed'
);
assert.match(handleUpdate, /coverUrl != cachedCoverUrl && coverUrl != pendingCoverUrl/);
assert.match(
  handleUpdate,
  /cachedCoverUrl = null\s+pendingCoverUrl = null\s+currentAlbumArt = null/,
  'an empty cover URL clears every cached bit of artwork'
);

// The bridge only promotes to a foreground service when none is running, and
// otherwise uses a plain startService() so syncs cannot retrigger the crash.
const updateState = sliceBetween(SIDDTIFY_MEDIA_BRIDGE_KT, 'fun updateState', 'fun stop(');
assert.match(updateState, /putExtra\(MediaPlaybackService.EXTRA_BUFFERING, buffering\)/);
assert.match(SIDDTIFY_MEDIA_BRIDGE_KT, /manager.mode == AudioManager.MODE_NORMAL/);
const runningIndex = updateState.indexOf('MediaPlaybackService.isRunning');
const promoteIndex = updateState.indexOf('ContextCompat.startForegroundService');
assert.ok(runningIndex !== -1, 'updateState checks MediaPlaybackService.isRunning');
assert.ok(promoteIndex !== -1, 'updateState can still promote to foreground');
assert.ok(runningIndex < promoteIndex, 'isRunning is checked before starting a foreground service');
assert.match(
  updateState.slice(runningIndex, promoteIndex),
  /appContext\.startService\(intent\)/,
  'a running service receives plain startService() updates'
);
assert.match(
  updateState,
  /(?:^|\n)\s*\} else if \(isPlaying\) \{\s*\n\s*ContextCompat\.startForegroundService/,
  'foreground start only happens for a stopped service that is playing'
);

// Back press after destruction is a no-op.
const rootBack = MAIN_ACTIVITY_KT.slice(MAIN_ACTIVITY_KT.indexOf('private fun handleRootBack'));
assert.match(rootBack, /if \(isDestroyed \|\| isFinishing\) return/, 'handleRootBack bails out on a dead Activity');
assert.ok(
  rootBack.indexOf('isDestroyed') < rootBack.indexOf('MediaPlaybackService.isPlaying'),
  'the lifecycle guard runs before touching playback state'
);

console.log('Android media patch checks passed.');
