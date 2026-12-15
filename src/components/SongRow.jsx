import React, { memo, useCallback, useRef } from 'react';
import { Check, Heart, Loader2, MoreHorizontal } from 'lucide-react';
import { formatTime } from '../services/formatTime';

const TOUCH_HINT_DELAY_MS = 90;
const TOUCH_CANCEL_MOVE_PX = 8;

let lastPointerMoveAt = 0;
if (typeof window !== 'undefined') {
  window.addEventListener(
    'mousemove',
    () => {
      lastPointerMoveAt = performance.now();
    },
    { passive: true }
  );
}

// Rows are memoized on purpose: a playlist can hold hundreds of tracks, and the
// only state that changes during playback lives outside this subtree. Every
// prop must stay referentially stable for the memo to hold.
// onRemove is optional: its presence is what makes the row a playlist row, and
// it is what puts "Remove from this playlist" in the menu.
function SongRow({
  track,
  index,
  isActive,
  isLiked,
  isOffline,
  downloadPercent = null,
  downloadStatus = null,
  onToggleLiked,
  onMenu,
  onSelect,
  onHint,
  onCancelHint
}) {
  const touchStartRef = useRef(null);
  const isDownloading = downloadStatus === 'downloading';
  const isQueued = downloadStatus === 'queued';
  const normalizedPercent = Number.isFinite(downloadPercent)
    ? Math.max(0, Math.min(99, Math.round(downloadPercent)))
    : 0;

  // A track without a direct URL is still playable when the resolver is
  // expected to produce one - that is every search result and yt-dlp import.
  const canPlay = Boolean(track.audioUrl) || track.requiresFullAudio === true || Boolean(isOffline);

  const handleClick = useCallback(() => {
    if (!canPlay) {
      console.warn('[Kymo] No playable audio for track:', track.title);
      return;
    }
    onSelect(track);
  }, [canPlay, onSelect, track]);

  const handleLike = useCallback((event) => {
    event.stopPropagation();
    onToggleLiked(track);
  }, [onToggleLiked, track]);

  // The button's own position is handed to the menu so it can be anchored
  // outside the list's scroll container.
  const handleMenu = useCallback((event) => {
    event.stopPropagation();
    onMenu(track, event.currentTarget.getBoundingClientRect());
  }, [onMenu, track]);

  // Resolving the stream costs about three seconds, so it starts while the
  // pointer is still resting here rather than on the click. The player debounces
  // this, so sweeping the cursor down a list does not spawn anything per row.
  const handleEnter = useCallback(() => {
    if (!canPlay) return;
    if (typeof performance !== 'undefined' && performance.now() - lastPointerMoveAt > 150) return;
    onHint?.(track);
  }, [canPlay, onHint, track]);

  // Pre-warm stream resolution briefly after single-finger touch start so
  // genuine taps get a head start while scroll gestures cancel before firing.
  const handleTouchStart = useCallback((event) => {
    if (!canPlay || !event.touches || event.touches.length !== 1 || event.target.closest?.('button')) {
      touchStartRef.current = null;
      return;
    }
    const touch = event.touches[0];
    touchStartRef.current = { x: touch.clientX, y: touch.clientY };
    onHint?.(track, { delayMs: TOUCH_HINT_DELAY_MS });
  }, [canPlay, onHint, track]);

  const handleTouchMove = useCallback((event) => {
    const start = touchStartRef.current;
    if (!start) return;
    const touch = event.touches?.[0];
    if (!touch || Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > TOUCH_CANCEL_MOVE_PX) {
      touchStartRef.current = null;
      onCancelHint?.();
    }
  }, [onCancelHint]);

  const handleTouchCancel = useCallback(() => {
    touchStartRef.current = null;
    onCancelHint?.();
  }, [onCancelHint]);

  const handleTouchEnd = useCallback(() => {
    touchStartRef.current = null;
  }, []);

  return (
    <div
      className={`song-row${isActive ? ' is-active' : ''}${canPlay ? '' : ' is-unplayable'}${isDownloading ? ' is-downloading' : ''}`}
      onClick={handleClick}
      onMouseEnter={handleEnter}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchCancel={handleTouchCancel}
      onTouchEnd={handleTouchEnd}
      aria-current={isActive ? 'true' : undefined}
    >
      <span className="song-index">{index + 1}</span>
      {track.cover && (
        // loading="lazy" is the whole reason this list is affordable. A 97 track
        // playlist used to request and decode every cover the moment it opened -
        // 98 images, 129 MB of decoded bitmaps - for rows that are 45px tall and
        // mostly scrolled out of view, all competing with the audio stream for
        // bandwidth. decoding="async" keeps that decode off the frame that shows
        // the image.
        <img src={track.cover} alt="" className="song-cover" loading="lazy" decoding="async" width="45" height="45" />
      )}
      <div className="song-meta">
        <h4 className="song-title">
          {isActive && (
            <span className="song-eq" aria-hidden="true">
              <span /><span /><span />
            </span>
          )}
          {track.title}
          {/* A copy on disk, so this row plays with no connection. Labelled for
              screen readers rather than left as a bare tick. */}
          {isOffline && (
            <span className="song-offline-badge" title="Available offline" aria-label="Available offline">
              <Check size={12} />
            </span>
          )}
        </h4>
        <p className="song-artist">
          {track.artist}
          {track.previewOnly && <span title="Only the 30-second Spotify preview is available"> · preview</span>}
        </p>
        {isDownloading && (
          <div className="song-download-progress">
            <div
              className="song-download-bar"
              role="progressbar"
              aria-valuenow={normalizedPercent}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label={`Downloading ${track.title}: ${normalizedPercent}%`}
            >
              <span className="song-download-fill" style={{ width: `${normalizedPercent}%` }} />
            </div>
            <span className="song-download-label">
              <Loader2 size={11} className="is-spinning" aria-hidden="true" />
              <span>{normalizedPercent > 0 ? `${normalizedPercent}%` : 'Starting...'}</span>
            </span>
          </div>
        )}
        {isQueued && (
          <div className="song-download-progress is-queued">
            <span className="song-download-label">Waiting...</span>
          </div>
        )}
      </div>
      <span className="song-duration">{formatTime(track.duration)}</span>
      <button
        className={`song-like${isLiked ? ' is-liked' : ''}`}
        aria-label={isLiked ? `Remove ${track.title} from Liked Songs` : `Save ${track.title} to Liked Songs`}
        aria-pressed={Boolean(isLiked)}
        title={isLiked ? 'Saved to Liked Songs' : 'Save to Liked Songs'}
        onClick={handleLike}
      >
        {isLiked ? <Check size={16} /> : <Heart size={16} />}
      </button>
      <button
        className="song-menu-trigger"
        aria-label={`More options for ${track.title}`}
        aria-haspopup="menu"
        title="More options"
        onClick={handleMenu}
      >
        <MoreHorizontal size={16} />
      </button>
    </div>
  );
}

export default memo(SongRow);