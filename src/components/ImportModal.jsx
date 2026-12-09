import React, { useEffect } from 'react';
import { Sparkles, X } from 'lucide-react';
import { PLAYLIST_NAME_MAX } from '../services/library';

export default function ImportModal({
  url,
  onUrlChange,
  playlists = [],
  targetMode = 'new',
  onTargetModeChange,
  targetPlaylistId = '',
  onTargetPlaylistIdChange,
  playlistName = '',
  onPlaylistNameChange,
  onSubmit,
  onClose,
  importing,
  progress,
  statusText,
  error,
  toolStatus,
  canConnectSpotify,
  connectingSpotify,
  onConnectSpotify,
  onDisconnectSpotify
}) {
  const hasExistingPlaylists = Array.isArray(playlists) && playlists.length > 0;
  const effectiveMode = targetMode === 'existing' && hasExistingPlaylists ? 'existing' : 'new';

  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key === 'Escape' && !importing) {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [importing, onClose]);

  return (
    <div className="modal-overlay" onClick={() => !importing && onClose()}>
      <div
        className="glass-strong animate-fadeIn import-modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="import-modal-title"
        onClick={(e) => e.stopPropagation()}
        style={{ width: 'min(480px, 100%)', padding: '28px', display: 'flex', flexDirection: 'column', gap: '20px', boxShadow: '0 24px 60px rgba(0,0,0,0.8)' }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <Sparkles size={22} color="#1db954" aria-hidden="true" />
            <h3 id="import-modal-title" style={{ fontSize: '18px', fontWeight: 'bold', margin: 0 }}>Import Links</h3>
          </div>
          {!importing && (
            <button type="button" className="btn-icon" onClick={onClose} aria-label="Close import dialog">
              <X size={18} aria-hidden="true" />
            </button>
          )}
        </div>

        <p style={{ color: 'var(--text-muted)', fontSize: '13.5px', lineHeight: '1.5', margin: 0 }}>
          Paste a Kymo, Spotify, YouTube, SoundCloud, or Bandcamp playlist link — or paste{' '}
          <strong>multiple YouTube video links (one per line)</strong> to build or expand a playlist.
        </p>

        {toolStatus?.loaded && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', fontSize: '12px', color: 'var(--text-muted)', padding: '10px 12px', borderRadius: '10px', background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.08)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
              <span>
                Spotify:{' '}
                <strong style={{ color: '#1db954' }}>
                  {toolStatus.spotifyConnected
                    ? 'Account connected (public & private)'
                    : toolStatus.spotifyTokenConfigured
                      ? 'Web API token configured'
                      : 'Full playlist import ready (public)'}
                </strong>
              </span>
              {canConnectSpotify && (
                toolStatus.spotifyConnected ? (
                  <button
                    type="button"
                    className="btn-glass"
                    onClick={onDisconnectSpotify}
                    disabled={importing || connectingSpotify}
                    style={{ padding: '4px 10px', fontSize: '11px' }}
                  >
                    Disconnect
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn-glass"
                    onClick={onConnectSpotify}
                    disabled={importing || connectingSpotify}
                    style={{ padding: '4px 10px', fontSize: '11px' }}
                  >
                    {connectingSpotify ? 'Connecting...' : 'Connect Spotify'}
                  </button>
                )
              )}
            </div>
            <span>
              yt-dlp (YouTube/SoundCloud/Bandcamp):{' '}
              <strong style={{ color: toolStatus.ytDlpInstalled ? '#1db954' : '#eab308' }}>
                {toolStatus.ytDlpInstalled ? toolStatus.ytDlpLabel : 'not detected'}
              </strong>
            </span>
          </div>
        )}

        <form onSubmit={onSubmit} className="import-modal-form">
          <div className="import-modal-group">
            <label htmlFor="import-urls-input" className="import-modal-label">
              Playlist or video links (one per line)
            </label>
            <textarea
              id="import-urls-input"
              rows={3}
              className="import-modal-field import-modal-textarea"
              placeholder={'https://kymo-share.kymo-music.workers.dev/p/...\nhttps://www.youtube.com/watch?v=...\nhttps://open.spotify.com/playlist/...'}
              value={url}
              onChange={(e) => onUrlChange(e.target.value)}
              disabled={importing}
            />
          </div>

          <div className="import-modal-group">
            <span className="import-modal-label" id="import-destination-label">Destination</span>
            <div className="import-modal-mode-group" role="radiogroup" aria-labelledby="import-destination-label">
              <button
                type="button"
                role="radio"
                aria-checked={effectiveMode === 'new'}
                className={`import-modal-mode-btn${effectiveMode === 'new' ? ' is-active' : ''}`}
                disabled={importing}
                onClick={() => onTargetModeChange?.('new')}
              >
                Create new playlist
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={effectiveMode === 'existing'}
                className={`import-modal-mode-btn${effectiveMode === 'existing' ? ' is-active' : ''}`}
                disabled={importing || !hasExistingPlaylists}
                onClick={() => onTargetModeChange?.('existing')}
              >
                Add to existing
              </button>
            </div>
          </div>

          {effectiveMode === 'new' ? (
            <div className="import-modal-group">
              <label htmlFor="import-playlist-name" className="import-modal-label">
                Playlist name (optional)
              </label>
              <input
                id="import-playlist-name"
                type="text"
                className="import-modal-field"
                placeholder="e.g. ASMR Tidur"
                maxLength={PLAYLIST_NAME_MAX}
                value={playlistName}
                onChange={(e) => onPlaylistNameChange?.(e.target.value)}
                disabled={importing}
              />
            </div>
          ) : (
            <div className="import-modal-group">
              <label htmlFor="import-target-playlist" className="import-modal-label">
                Add songs to playlist
              </label>
              <select
                id="import-target-playlist"
                className="import-modal-field import-modal-select"
                value={targetPlaylistId || playlists[0]?.id || ''}
                onChange={(e) => onTargetPlaylistIdChange?.(e.target.value)}
                disabled={importing}
              >
                {playlists.map((pl) => (
                  <option key={pl.id} value={pl.id}>
                    {pl.name} ({pl.songs?.length ?? 0})
                  </option>
                ))}
              </select>
            </div>
          )}

          {importing && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }} role="status">
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px', color: 'var(--text-muted)' }}>
                <span>{statusText}</span>
                <span>{progress}%</span>
              </div>
              <div style={{ width: '100%', height: '6px', background: 'rgba(255,255,255,0.1)', borderRadius: '3px', overflow: 'hidden' }}>
                <div style={{ width: `${progress}%`, height: '100%', background: '#1db954', transition: 'width 0.3s ease' }} />
              </div>
            </div>
          )}

          {error && !importing && (
            <p role="alert" style={{ margin: 0, fontSize: '13px', color: '#fb7185' }}>{error}</p>
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '12px', marginTop: '4px' }}>
            {!importing && (
              <button type="button" className="btn-glass" onClick={onClose}>Cancel</button>
            )}
            <button type="submit" className="btn-primary" disabled={importing || !url.trim()}>
              {importing ? 'Importing...' : effectiveMode === 'existing' ? 'Add to Playlist' : 'Start Import'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
