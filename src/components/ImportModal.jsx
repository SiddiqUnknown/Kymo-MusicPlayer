import React, { useEffect, useState } from 'react';
import { Info, Link2, X } from 'lucide-react';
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
  const [showInfo, setShowInfo] = useState(false);
  const hasExistingPlaylists = Array.isArray(playlists) && playlists.length > 0;
  const effectiveMode = targetMode === 'existing' && hasExistingPlaylists ? 'existing' : 'new';

  const spotifyLabel = toolStatus?.spotifyConnected ? 'Spotify connected' : 'Spotify ready';
  const secondaryStatus = toolStatus?.ytDlpInstalled
    ? { label: 'yt-dlp ready', ready: true }
    : (toolStatus?.youtubeBuiltin || !toolStatus?.loaded)
      ? { label: 'YouTube ready', ready: true }
      : { label: 'YouTube & Spotify', ready: false };

  const engineDetail = toolStatus?.ytDlpInstalled
    ? (toolStatus.ytDlpLabel || 'yt-dlp')
    : 'Built-in YouTube engine';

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
      >
        <div className="import-modal-header">
          <div className="import-modal-heading">
            <Link2 size={20} color="#1db954" aria-hidden="true" />
            <h3 id="import-modal-title" className="import-modal-title">Import links</h3>
          </div>
          {!importing && (
            <button type="button" className="btn-icon" onClick={onClose} aria-label="Close import dialog">
              <X size={18} aria-hidden="true" />
            </button>
          )}
        </div>

        <form onSubmit={onSubmit} className="import-modal-form">
          <textarea
            id="import-urls-input"
            rows={3}
            className="import-modal-field import-modal-textarea"
            aria-label="Paste playlist or video links, one per line"
            placeholder="Paste playlist or video links, one per line"
            value={url}
            onChange={(e) => onUrlChange(e.target.value)}
            disabled={importing}
          />

          <div className="import-modal-status-row">
            <div className="import-modal-status-items">
              <span className="import-modal-status-item">
                <span className="import-modal-status-dot is-ready" aria-hidden="true" />
                <span>{spotifyLabel}</span>
              </span>
              <span className="import-modal-status-item">
                <span
                  className={`import-modal-status-dot${secondaryStatus.ready ? ' is-ready' : ' is-neutral'}`}
                  aria-hidden="true"
                />
                <span>{secondaryStatus.label}</span>
              </span>
            </div>

            <button
              type="button"
              className={`btn-icon import-modal-info-btn${showInfo ? ' is-active' : ''}`}
              onClick={() => setShowInfo((prev) => !prev)}
              aria-label="Import info"
              aria-expanded={showInfo}
              aria-controls="import-modal-info-panel"
            >
              <Info size={18} aria-hidden="true" />
            </button>
          </div>

          {showInfo && (
            <div id="import-modal-info-panel" className="import-modal-info-panel">
              <p className="import-modal-info-copy">
                Supports Kymo share links, Spotify playlists &amp; tracks, and YouTube videos or playlists
                {toolStatus?.ytDlpInstalled ? ', plus SoundCloud & Bandcamp via yt-dlp.' : '.'}
              </p>
              <div className="import-modal-info-meta">
                <span>
                  Engine: <strong>{engineDetail}</strong>
                </span>
                {canConnectSpotify && (
                  toolStatus?.spotifyConnected ? (
                    <button
                      type="button"
                      className="btn-glass import-modal-spotify-btn"
                      onClick={onDisconnectSpotify}
                      disabled={importing || connectingSpotify}
                    >
                      Disconnect
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn-glass import-modal-spotify-btn"
                      onClick={onConnectSpotify}
                      disabled={importing || connectingSpotify}
                    >
                      {connectingSpotify ? 'Connecting...' : 'Connect Spotify'}
                    </button>
                  )
                )}
              </div>
            </div>
          )}

          <div className="import-modal-mode-group" role="radiogroup" aria-label="Import destination">
            <button
              type="button"
              role="radio"
              aria-checked={effectiveMode === 'new'}
              className={`import-modal-mode-btn${effectiveMode === 'new' ? ' is-active' : ''}`}
              disabled={importing}
              onClick={() => onTargetModeChange?.('new')}
            >
              New playlist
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

          {effectiveMode === 'new' ? (
            <input
              id="import-playlist-name"
              type="text"
              className="import-modal-field"
              placeholder="Playlist name (optional)"
              aria-label="Playlist name (optional)"
              maxLength={PLAYLIST_NAME_MAX}
              value={playlistName}
              onChange={(e) => onPlaylistNameChange?.(e.target.value)}
              disabled={importing}
            />
          ) : (
            <select
              id="import-target-playlist"
              className="import-modal-field import-modal-select"
              aria-label="Add songs to playlist"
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
          )}

          {importing && (
            <div className="import-modal-progress" role="status">
              <div className="import-modal-progress-meta">
                <span>{statusText}</span>
                <span>{progress}%</span>
              </div>
              <div className="import-modal-progress-track">
                <div className="import-modal-progress-fill" style={{ width: `${progress}%` }} />
              </div>
            </div>
          )}

          {error && !importing && (
            <p role="alert" className="import-modal-error">{error}</p>
          )}

          <button
            type="submit"
            className="btn-primary import-modal-submit"
            disabled={importing || !url.trim()}
          >
            {importing ? 'Importing...' : effectiveMode === 'existing' ? 'Add to playlist' : 'Start import'}
          </button>
        </form>
      </div>
    </div>
  );
}
