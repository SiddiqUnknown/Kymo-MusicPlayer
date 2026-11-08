import { useEffect } from 'react';
import { audioPlayer } from '../services/audioPlayer';

// Chromium exposes the OS media controls (Windows Media Session, lock screen,
// hardware media keys) through navigator.mediaSession. Without it, playback is
// invisible outside the app window.
const supportsMediaSession = typeof navigator !== 'undefined' && 'mediaSession' in navigator;

const BASE_TITLE = 'SiddTify';

const applyTitle = (track) => {
  if (typeof document === 'undefined') return;
  document.title = track?.title ? `${track.title} - ${track.artist} - ${BASE_TITLE}` : BASE_TITLE;
};

/**
 * Keeps the OS media session and the window title in step with what is playing.
 *
 * Handlers are bound once; they read from audioPlayer at press time so the
 * session never captures a stale track.
 */
export function useMediaSession(currentTrack) {
  useEffect(() => {
    applyTitle(currentTrack);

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

  // Playback state is independent of which track is loaded, so it is driven by
  // the player rather than by the metadata above.
  useEffect(() => {
    if (!supportsMediaSession) return undefined;

    const unsubscribe = audioPlayer.subscribe((event) => {
      if (event !== 'play' && event !== 'pause') return;
      navigator.mediaSession.playbackState = audioPlayer.isPlaying ? 'playing' : 'paused';
    });

    return () => {
      unsubscribe();
      navigator.mediaSession.playbackState = 'none';
    };
  }, []);
}