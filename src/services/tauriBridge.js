import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

/**
 * Initializes window.siddtifyApi when running in a Tauri webview environment.
 * If running inside Electron, preload.js already populated window.siddtifyApi,
 * so this is a harmless no-op.
 */
export function setupTauriBridge() {
  if (typeof window === 'undefined') return;

  // Check if we are running in a Tauri environment
  const isTauri = Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__);
  if (!isTauri) return;

  window.siddtifyApi = {
    window: {
      minimize: () => invoke('window_minimize'),
      maximize: () => invoke('window_maximize'),
      close: () => invoke('window_close')
    },
    spotify: {
      fetchTrack: (url) => invoke('spotify_fetch_track', { url }),
      fetchPlaylist: (url) => invoke('spotify_fetch_playlist', { url }),
      authStatus: () => invoke('spotify_auth_status'),
      connect: () => invoke('spotify_connect'),
      disconnect: () => invoke('spotify_disconnect')
    },
    playlists: {
      load: () => invoke('playlists_load'),
      save: (payload) => invoke('playlists_save', { payload })
    },
    listenHistory: {
      load: () => invoke('listen_history_load'),
      save: (plays, played) => {
        const payload = Array.isArray(plays) ? { plays, played } : plays;
        return invoke('listen_history_save', { payload });
      }
    },
    playbackState: {
      load: () => invoke('playback_state_load'),
      save: (state) => invoke('playback_state_save', { payload: { state } })
    },
    stream: {
      resolveFullAudio: (track) => invoke('stream_resolve_full_audio', { track })
    },
    search: {
      songs: (query) => invoke('search_songs', { query })
    },
    trending: {
      music: () => invoke('trending_music')
    },
    recommend: {
      music: (payload) => invoke('recommend_music', { payload })
    },
    lyrics: {
      fetch: (track) => invoke('lyrics_fetch', { track })
    },
    offline: {
      load: () => invoke('offline_load'),
      download: (tracks) => invoke('offline_download', { payload: Array.isArray(tracks) ? { tracks } : tracks }),
      delete: (ids) => invoke('offline_delete', { payload: Array.isArray(ids) ? { ids } : ids }),
      onProgress: (callback) => {
        let disposed = false;
        let unlisten = null;
        listen('offline:progress', (event) => {
          if (typeof callback === 'function') {
            callback(event.payload);
          }
        }).then((fn) => {
          if (disposed) fn();
          else unlisten = fn;
        }).catch((err) => {
          console.warn('[TauriBridge] Failed to listen to offline:progress:', err);
        });

        return () => {
          disposed = true;
          if (unlisten) unlisten();
        };
      }
    },
    tools: {
      status: () => invoke('tools_status')
    },
    shell: {
      openExternal: (url) => invoke('shell_open_external', { url })
    }
  };

  console.log('[TauriBridge] SiddTify API exposed to renderer via Tauri invoke');
}
