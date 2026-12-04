import React from 'react';
import { Sparkles, X } from 'lucide-react';

export default function ImportModal({
  url,
  onUrlChange,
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
  return (
    <div className="modal-overlay" onClick={() => !importing && onClose()}>
      <div
        className="glass-strong animate-fadeIn import-modal-card"
        onClick={(e) => e.stopPropagation()}
        style={{ width: 'min(450px, 100%)', padding: '32px', display: 'flex', flexDirection: 'column', gap: '24px', boxShadow: '0 24px 60px rgba(0,0,0,0.8)' }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <Sparkles size={22} color="#1db954" />
            <h3 style={{ fontSize: '18px', fontWeight: 'bold', margin: 0 }}>Import Playlist or Track</h3>
          </div>
          {!importing && (
            <button className="btn-icon" onClick={onClose} aria-label="Close import dialog">
              <X size={18} />
            </button>
          )}
        </div>

        <p style={{ color: 'var(--text-muted)', fontSize: '14px', lineHeight: '1.5', margin: 0 }}>
          Paste a <strong>track</strong> link from Spotify to play that song straight away. A <strong>playlist</strong> link
          imports the full tracklist from Spotify, YouTube, SoundCloud, or Bandcamp — or re-syncs an existing playlist in your
          library. Connect your Spotify account below if you also want to import private playlists.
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

        <form onSubmit={onSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <input
            type="text"
            placeholder="https://open.spotify.com/track/... or a playlist/video URL from Spotify/YouTube/SoundCloud/Bandcamp"
            value={url}
            onChange={(e) => onUrlChange(e.target.value)}
            disabled={importing}
            style={{
              background: 'rgba(255,255,255,0.06)',
              border: '1px solid rgba(255,255,255,0.12)',
              borderRadius: '12px',
              padding: '12px 16px',
              color: '#fff',
              fontSize: '14px',
              outline: 'none'
            }}
          />

          {importing && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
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
            <p style={{ margin: 0, fontSize: '13px', color: '#e11d48' }}>{error}</p>
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '12px', marginTop: '8px' }}>
            {!importing && (
              <button type="button" className="btn-glass" onClick={onClose}>Cancel</button>
            )}
            <button type="submit" className="btn-primary" disabled={importing || !url.trim()}>
              {importing ? 'Importing...' : 'Start Import'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
