const { contextBridge, ipcRenderer } = require('electron');

// Channel names must stay in step with electron/main.js.
// scripts/verify-ipc-channels.mjs fails the build if they drift.
contextBridge.exposeInMainWorld('siddtifyApi', {
  window: {
    minimize: () => ipcRenderer.send('window:minimize'),
    maximize: () => ipcRenderer.send('window:maximize'),
    close: () => ipcRenderer.send('window:close')
  },
  spotify: {
    fetchTrack: (url) => ipcRenderer.invoke('spotify:fetchTrack', url),
    fetchPlaylist: (url) => ipcRenderer.invoke('spotify:fetchPlaylist', url),
    authStatus: () => ipcRenderer.invoke('spotify:authStatus'),
    connect: () => ipcRenderer.invoke('spotify:connect'),
    disconnect: () => ipcRenderer.invoke('spotify:disconnect')
  },
  playlists: {
    load: () => ipcRenderer.invoke('playlists:load'),
    save: (playlists) => ipcRenderer.invoke('playlists:save', { playlists })
  },
  listenHistory: {
    load: () => ipcRenderer.invoke('listenHistory:load'),
    save: (plays, played) => ipcRenderer.invoke('listenHistory:save', { plays, played })
  },
  stream: {
    resolveFullAudio: (track) => ipcRenderer.invoke('stream:resolveFullAudio', track)
  },
  search: {
    songs: (query) => ipcRenderer.invoke('search:songs', query)
  },
  trending: {
    music: () => ipcRenderer.invoke('trending:music')
  },
  recommend: {
    music: (payload) => ipcRenderer.invoke('recommend:music', payload)
  },
  lyrics: {
    fetch: (track) => ipcRenderer.invoke('lyrics:fetch', track)
  },
  offline: {
    load: () => ipcRenderer.invoke('offline:load'),
    download: (tracks) => ipcRenderer.invoke('offline:download', { tracks }),
    delete: (ids) => ipcRenderer.invoke('offline:delete', { ids }),
    // Progress is pushed per track rather than returned, because a long download
    // would otherwise leave the button frozen with no reading to show.
    onProgress: (callback) => {
      const listener = (event, progress) => callback(progress);
      ipcRenderer.on('offline:progress', listener);
      return () => ipcRenderer.removeListener('offline:progress', listener);
    }
  },
  tools: {
    status: () => ipcRenderer.invoke('tools:status')
  },
  shell: {
    openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url)
  }
});

console.log('[Preload] SiddTify API exposed to renderer');