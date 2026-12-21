import { useEffect, useRef } from 'react';
import { audioPlayer } from '../services/audioPlayer';

// Chromium exposes the OS media controls (Windows Media Session, lock screen,
// hardware media keys) through navigator.mediaSession. Without it, playback is
// invisible outside the app window.
const supportsMediaSession = typeof navigator !== 'undefined' && 'mediaSession' in navigator;

const BASE_TITLE = 'Kymo';
const ANDROID_POSITION_SYNC_MS = 10000;

const applyTitle = (track) => {
  if (typeof document === 'undefined') return;
  document.title = track?.title ? `${track.title} - ${track.artist} - ${BASE_TITLE}` : BASE_TITLE;
};

const getAndroidMediaBridge = () => (
  typeof window !== 'undefined' ? window.SiddtifyAndroidMedia : null
);

const toSafeMs = (seconds) => {
  const value = Number(seconds);
  return Number.isFinite(value) && value > 0
    ? Math.min(Math.floor(value * 1000), Number.MAX_SAFE_INTEGER)
    : 0;
};

const syncAndroidMediaState = (track) => {
  const bridge = getAndroidMediaBridge();
  if (!bridge) return;

  try {
    if (!track) {
      if (typeof bridge.stop === 'function') bridge.stop();
      return;
    }

    if (typeof bridge.updateState !== 'function') return;
    const positionMs = toSafeMs(audioPlayer.getCurrentTime());
    const durationMs = toSafeMs(audioPlayer.getEffectiveDuration());
    // The service stays foreground during a gap, with its position clock stopped.
    const activePlayback = audioPlayer.isPlaying || audioPlayer.wantsPlay;
    bridge.updateState(
      String(track.title || 'Unknown track'),
      String(track.artist || 'Unknown artist'),
      String(track.album || ''),
      String(track.cover || ''),
      activePlayback,
      positionMs,
      durationMs,
      activePlayback && !audioPlayer.isPlaying
    );
  } catch (error) {
    console.warn('[AndroidMedia] Could not sync playback state:', error);
  }
};

/**
 * Keeps the OS media session, Android native media notification, and the window
 * title in step with what is playing.
 *
 * Handlers are bound once; they read from audioPlayer at press time so the
 * session never captures a stale track.
 */
export function useMediaSession(currentTrack) {
  const currentTrackRef = useRef(currentTrack);
  currentTrackRef.current = currentTrack;

  useEffect(() => {
    applyTitle(currentTrack);
    syncAndroidMediaState(currentTrack);

    if (!supportsMediaSession) return undefined;

    const session = navigator.mediaSession;

    try {
      if (currentTrack) {
        session.metadata = new MediaMetadata({
          title: currentTrack.title || 'Unknown track',
          artist: currentTrack.artist || 'Unknown artist',
          album: currentTrack.album || '',
          artwork: currentTrack.cover ? [{ src: currentTrack.cover, sizes: '512x512' }] : []
        });
      } else {
        session.metadata = null;
      }
    } catch (error) {
      // A cover URL Chromium cannot decode must not take the rest of the
      // session down with it.
      console.warn('[MediaSession] Could not set metadata:', error);
    }

    const handlers = {
      play: () => audioPlayer.play(),
      pause: () => audioPlayer.pause(),
      previoustrack: () => audioPlayer.previous(),
      nexttrack: () => audioPlayer.next(),
      seekbackward: (details) => audioPlayer.seek(audioPlayer.getCurrentTime() - (details?.seekOffset || 10)),
      seekforward: (details) => audioPlayer.seek(audioPlayer.getCurrentTime() + (details?.seekOffset || 10)),
      seekto: (details) => {
        if (typeof details?.seekTime === 'number') audioPlayer.seek(details.seekTime);
      },
      stop: () => {
        audioPlayer.pause();
        audioPlayer.seek(0);
      }
    };

    for (const [action, handler] of Object.entries(handlers)) {
      try {
        session.setActionHandler(action, handler);
      } catch {
        // Unsupported actions throw; the rest of the session still works.
      }
    }

    return () => {
      for (const action of Object.keys(handlers)) {
        try {
          session.setActionHandler(action, null);
        } catch {
          // Nothing to clear for an action Chromium never accepted.
        }
      }
    };
  }, [currentTrack]);

  // Native Android MediaPlaybackService dispatches media button & notification
  // actions into the WebView via window.__siddtifyMediaAction.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;

    const handleAndroidMediaAction = (action, argMs) => {
      switch (action) {
        case 'check':
          audioPlayer.checkPlayback();
          break;
        case 'play':
          audioPlayer.play();
          break;
        case 'pause':
          audioPlayer.pause();
          break;
        case 'toggle':
          // The native notification shows Pause throughout buffering.
          if (audioPlayer.wantsPlay) audioPlayer.pause();
          else audioPlayer.play();
          break;
        case 'next':
          audioPlayer.next();
          break;
        case 'previous':
          audioPlayer.previous();
          break;
        case 'seek':
          if (typeof argMs === 'number' && Number.isFinite(argMs)) {
            audioPlayer.seek(Math.max(0, argMs / 1000));
          }
          break;
        case 'stop':
          audioPlayer.pause();
          audioPlayer.seek(0);
          break;
        default:
          break;
      }
    };

    window.__siddtifyMediaAction = handleAndroidMediaAction;

    return () => {
      if (window.__siddtifyMediaAction === handleAndroidMediaAction) {
        delete window.__siddtifyMediaAction;
      }
    };
  }, []);

  // Playback state is independent of which track is loaded, so it is driven by
  // the player rather than by the metadata above.
  useEffect(() => {
    let lastAndroidSyncAt = 0;

    const unsubscribe = audioPlayer.subscribe((event) => {
      if (
        supportsMediaSession
        && (event === 'play' || event === 'pause' || event === 'resolving' || event === 'trackchange' || event === 'buffering')
      ) {
        const active = Boolean(audioPlayer.isPlaying || audioPlayer.wantsPlay || audioPlayer.isResolving);
        navigator.mediaSession.playbackState = active ? 'playing' : 'paused';
      }

      if (
        event === 'play'
        || event === 'buffering'
        || event === 'pause'
        || event === 'resolving'
        || event === 'trackchange'
        || event === 'loadedmetadata'
        || event === 'durationchange'
        || event === 'seek'
      ) {
        lastAndroidSyncAt = Date.now();
        syncAndroidMediaState(audioPlayer.currentTrack || currentTrackRef.current);
        return;
      }

      if (event === 'timeupdate' && audioPlayer.isPlaying) {
        const now = Date.now();
        if (now - lastAndroidSyncAt >= ANDROID_POSITION_SYNC_MS) {
          lastAndroidSyncAt = now;
          syncAndroidMediaState(audioPlayer.currentTrack || currentTrackRef.current);
        }
      }
    });

    return () => {
      unsubscribe();
      if (supportsMediaSession) {
        navigator.mediaSession.playbackState = 'none';
      }
    };
  }, []);
}
