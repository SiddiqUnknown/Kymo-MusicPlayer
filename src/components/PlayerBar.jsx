import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown, ExternalLink, Heart, ListMusic, Mic2, Music, Pause, Play, Repeat, Shuffle, SkipBack, SkipForward, Volume2, VolumeX } from 'lucide-react';
import { audioPlayer } from '../services/audioPlayer';
import { formatTime } from '../services/formatTime';

// Owns the playback clock and transport state. Keeping this state out of App
// means the ~4Hz timeupdate tick re-renders only the transport strip instead of
// the whole shell, including the playlist list.
export default function PlayerBar({ showLyrics, onToggleLyrics, isLiked, onToggleLiked, onOpenExternal, onToggleQueue }) {
  const [currentTrack, setCurrentTrack] = useState(() => audioPlayer.currentTrack);
  const [isPlaying, setIsPlaying] = useState(audioPlayer.isPlaying);
  const [currentTime, setCurrentTime] = useState(() => audioPlayer.getCurrentTime());
  const [duration, setDuration] = useState(() => audioPlayer.getEffectiveDuration());
  const [volume, setVolume] = useState(audioPlayer.volume);
  const [shuffle, setShuffle] = useState(audioPlayer.shuffle);
  const [repeat, setRepeat] = useState(audioPlayer.repeat);
  const [streamState, setStreamState] = useState({ resolving: false, provider: null, reason: null });
  const [queueCount, setQueueCount] = useState(() => audioPlayer.getUpNext().length);
  const [isMobile, setIsMobile] = useState(() => (
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 768px)').matches
      : false
  ));
  const [mobileExpanded, setMobileExpanded] = useState(false);
  const touchStartRef = useRef(null);

  useEffect(() => {
    if (!mobileExpanded) {
      touchStartRef.current = null;
      return undefined;
    }
    const closeExpanded = () => setMobileExpanded(false);
    const onKeyDown = (event) => {
      if (event.key === 'Escape') closeExpanded();
    };
    document.addEventListener('keydown', onKeyDown);
    if (typeof window !== 'undefined') {
      window.__siddtifyCloseNowPlaying = closeExpanded;
    }
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      if (typeof window !== 'undefined' && window.__siddtifyCloseNowPlaying === closeExpanded) {
        delete window.__siddtifyCloseNowPlaying;
      }
    };
  }, [mobileExpanded]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mql = window.matchMedia('(max-width: 768px)');
    const handleChange = (event) => {
      setIsMobile(event.matches);
      if (!event.matches) setMobileExpanded(false);
    };
    setIsMobile(mql.matches);
    if (!mql.matches) setMobileExpanded(false);
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', handleChange);
      return () => mql.removeEventListener('change', handleChange);
    }
    if (typeof mql.addListener === 'function') {
      mql.addListener(handleChange);
      return () => mql.removeListener(handleChange);
    }
    return undefined;
  }, []);

  useEffect(() => {
    const unsubscribe = audioPlayer.subscribe((event, payload) => {
      switch (event) {
        case 'timeupdate':
        case 'seek':
          setCurrentTime(audioPlayer.getCurrentTime());
          setDuration(audioPlayer.getEffectiveDuration());
          break;
        case 'play':
          setIsPlaying(true);
          break;
        case 'pause':
          setIsPlaying(false);
          setStreamState((prev) => (prev.resolving ? { ...prev, resolving: false } : prev));
          break;
        case 'restore':
          setCurrentTrack(payload?.currentTrack ?? audioPlayer.currentTrack ?? null);
          setIsPlaying(Boolean(audioPlayer.isPlaying));
          setCurrentTime(audioPlayer.getCurrentTime());
          setDuration(audioPlayer.getEffectiveDuration());
          setQueueCount(audioPlayer.getUpNext().length);
          setStreamState({ resolving: false, provider: null, reason: null });
          break;
        case 'trackchange':
          setCurrentTrack(payload);
          setIsPlaying(audioPlayer.isPlaying);
          setCurrentTime(audioPlayer.getCurrentTime());
          setDuration(audioPlayer.getEffectiveDuration());
          setStreamState({ resolving: false, provider: payload?.resolvedProvider || null, reason: null });
          break;
        case 'loadedmetadata':
          setCurrentTime(audioPlayer.getCurrentTime());
          setDuration(audioPlayer.getEffectiveDuration());
          break;
        case 'volumechange':
          setVolume(payload);
          break;
        case 'shufflechange':
          setShuffle(payload);
          break;
        case 'repeatchange':
          setRepeat(payload);
          break;
        case 'resolving':
          setCurrentTrack((previous) => payload?.track || previous);
          setCurrentTime(audioPlayer.getCurrentTime());
          setDuration(Number(payload?.track?.duration) || audioPlayer.getEffectiveDuration() || 0);
          setStreamState({ resolving: true, provider: null, reason: null });
          break;
        case 'resolved':
          setStreamState({ resolving: false, provider: payload?.provider || null, reason: null });
          break;
        case 'unplayable':
          setStreamState({ resolving: false, provider: null, reason: payload?.reason || 'unplayable' });
          break;
        case 'queuechange':
          setQueueCount(payload?.upNext?.length || 0);
          break;
        default:
          break;
      }
    });

    return unsubscribe;
  }, []);

  const handlePlayToggle = useCallback(() => audioPlayer.togglePlay(), []);
  const handleNext = useCallback(() => audioPlayer.next(), []);
  const handlePrev = useCallback(() => audioPlayer.previous(), []);
  const handleToggleShuffle = useCallback(() => audioPlayer.toggleShuffle(), []);
  const handleToggleRepeat = useCallback(() => audioPlayer.toggleRepeat(), []);

  const handleSeek = useCallback((event) => {
    const time = Number(event.target.value);
    setCurrentTime(time);
    audioPlayer.seek(time);
  }, []);

  const handleVolumeChange = useCallback((event) => {
    audioPlayer.setVolume(Number(event.target.value));
  }, []);

  const handleToggleMute = useCallback(() => {
    audioPlayer.toggleMute();
  }, []);

  const handleToggleLiked = useCallback(() => {
    if (currentTrack) onToggleLiked(currentTrack);
  }, [currentTrack, onToggleLiked]);

  const handleOpenExternal = useCallback(() => {
    if (currentTrack?.sourcePageUrl) onOpenExternal(currentTrack.sourcePageUrl);
  }, [currentTrack, onOpenExternal]);

  const handleCloseSheet = useCallback(() => setMobileExpanded(false), []);

  const handleTrackClick = useCallback(() => {
    const matchesMobile = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 768px)').matches
      : false;
    if (matchesMobile && !mobileExpanded) {
      setMobileExpanded(true);
    }
  }, [mobileExpanded]);

  const handleQueueTrigger = useCallback(() => {
    setMobileExpanded(false);
    onToggleQueue();
  }, [onToggleQueue]);

  const handleLyricsTrigger = useCallback(() => {
    setMobileExpanded(false);
    onToggleLyrics();
  }, [onToggleLyrics]);

  const handleSheetTouchStart = useCallback((event) => {
    if (
      !mobileExpanded
      || !event.touches
      || event.touches.length !== 1
      || event.target.closest?.('button:not(.player-bar-track-trigger)')
    ) {
      touchStartRef.current = null;
      return;
    }
    const touch = event.touches[0];
    touchStartRef.current = {
      id: touch.identifier,
      x: touch.clientX,
      y: touch.clientY,
      scrollTop: event.currentTarget.closest('.player-bar')?.scrollTop || 0
    };
  }, [mobileExpanded]);

  const handleSheetTouchCancel = useCallback(() => {
    touchStartRef.current = null;
  }, []);

  const handleSheetHeaderTouchEnd = useCallback((event) => {
    if (!mobileExpanded || !touchStartRef.current) return;
    const start = touchStartRef.current;
    const touch = Array.from(event.changedTouches || []).find((t) => t.identifier === start.id);
    if (!touch) return;
    touchStartRef.current = null;
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    const currentScrollTop = event.currentTarget.closest('.player-bar')?.scrollTop || 0;
    if (start.scrollTop <= 0 && currentScrollTop <= 0 && dy > 70 && Math.abs(dy) > Math.abs(dx) * 1.2) {
      setMobileExpanded(false);
    }
  }, [mobileExpanded]);

  const handleTrackTouchEnd = useCallback((event) => {
    if (!mobileExpanded || !touchStartRef.current) return;
    const start = touchStartRef.current;
    const touch = Array.from(event.changedTouches || []).find((t) => t.identifier === start.id);
    if (!touch) return;
    touchStartRef.current = null;
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    const currentScrollTop = event.currentTarget.closest('.player-bar')?.scrollTop || 0;
    if (start.scrollTop <= 0 && currentScrollTop <= 0 && dy > 70 && Math.abs(dy) > Math.abs(dx) * 1.2) {
      setMobileExpanded(false);
    } else if (dx < -60 && Math.abs(dx) > Math.abs(dy) * 1.2) {
      handleNext();
    } else if (dx > 60 && Math.abs(dx) > Math.abs(dy) * 1.2) {
      handlePrev();
    }
  }, [mobileExpanded, handleNext, handlePrev]);

  const seekMax = duration || currentTime || 1;
  // Drives the played/unplayed split of the seek track. A custom property
  // rather than an inline background: the gradient lives on
  // ::-webkit-slider-runnable-track, which inline styles cannot reach.
  const progressPercent = duration > 0 ? Math.min(100, Math.max(0, (currentTime / duration) * 100)) : 0;
  // Nothing plays until the user picks something, so the strip says so instead
  // of showing an empty shell.
  const hasTrack = Boolean(currentTrack);
  // audioPlayer is the single source of truth for volume, so mute is derived
  // rather than tracked separately: an external change cannot desynchronise it.
  const isMuted = volume === 0;

  return (
    <div
      className={`glass player-bar${isPlaying ? ' is-playing' : ' is-paused'}${mobileExpanded ? ' is-mobile-expanded' : ''}`}
      role={mobileExpanded ? 'dialog' : undefined}
      aria-modal={mobileExpanded ? 'true' : undefined}
      aria-label={mobileExpanded ? 'Now Playing' : undefined}
    >
      <div className="player-bar-sheet-bg" aria-hidden="true">
        {currentTrack?.cover && <img src={currentTrack.cover} alt="" className="player-bar-sheet-bg-img" />}
        <div className="player-bar-sheet-bg-tint" />
      </div>

      <div
        className="player-bar-mini-progress"
        style={{ '--progress': `${progressPercent}%` }}
        aria-hidden="true"
      />

      <div
        className="player-bar-sheet-header"
        onTouchStart={handleSheetTouchStart}
        onTouchEnd={handleSheetHeaderTouchEnd}
        onTouchCancel={handleSheetTouchCancel}
      >
        <span className="player-bar-sheet-handle" aria-hidden="true" />
        <div className="player-bar-sheet-bar">
          <button
            type="button"
            className="btn-icon"
            onClick={handleCloseSheet}
            aria-label="Close player"
          >
            <ChevronDown size={22} />
          </button>
          <span className="player-bar-sheet-eyebrow">Now Playing</span>
          <button
            type="button"
            className="btn-icon player-bar-sheet-queue"
            onClick={handleQueueTrigger}
            aria-label={`Up Next (${queueCount} track${queueCount === 1 ? '' : 's'})`}
          >
            <ListMusic size={18} />
            {queueCount > 0 && (
              <span className="player-bar-sheet-badge">{queueCount}</span>
            )}
          </button>
        </div>
      </div>

      {/* Left: Track Info */}
      <div
        className="player-bar-track"
        onTouchStart={handleSheetTouchStart}
        onTouchEnd={handleTrackTouchEnd}
        onTouchCancel={handleSheetTouchCancel}
      >
        <button
          type="button"
          className="player-bar-track-trigger"
          onClick={handleTrackClick}
          onMouseDown={(event) => {
            if (!isMobile || mobileExpanded) event.preventDefault();
          }}
          tabIndex={isMobile && !mobileExpanded ? 0 : -1}
          aria-label="Expand Now Playing"
          aria-expanded={mobileExpanded}
        >
          {currentTrack?.cover ? (
            <img src={currentTrack.cover} alt="" className="player-bar-cover" />
          ) : (
            <div className="player-bar-cover player-bar-cover-empty">
              <Music size={22} color="var(--text-muted)" />
            </div>
          )}
          <div className="player-bar-track-text">
            <span className="player-bar-title">{hasTrack ? currentTrack.title : 'Nothing playing'}</span>
            <span className="player-bar-artist">{hasTrack ? currentTrack.artist : 'Pick a track to start'}</span>
          </div>
        </button>
        <div className="player-bar-track-actions">
          <button
            type="button"
            className={`btn-icon btn-icon-sm${isLiked ? ' active' : ''}`}
            onClick={(e) => {
              e.stopPropagation();
              handleToggleLiked();
            }}
            disabled={!hasTrack}
            aria-pressed={isLiked}
            aria-label={isLiked ? 'Remove from Liked Songs' : 'Add to Liked Songs'}
            title={isLiked ? 'Remove from Liked Songs' : 'Add to Liked Songs'}
          >
            <Heart size={16} fill={isLiked ? 'currentColor' : 'none'} />
          </button>
          <button
            type="button"
            className="btn-icon btn-icon-sm player-bar-external"
            onClick={(e) => {
              e.stopPropagation();
              handleOpenExternal();
            }}
            disabled={!currentTrack?.sourcePageUrl}
            aria-label="Open source page in browser"
            title={currentTrack?.sourcePageUrl ? 'Open source page in browser' : 'No source page for this track'}
          >
            <ExternalLink size={15} />
          </button>
          <button
            type="button"
            className="btn-play player-bar-mini-play"
            onClick={(e) => {
              e.stopPropagation();
              handlePlayToggle();
            }}
            aria-label={isPlaying ? 'Pause' : 'Play'}
          >
            {isPlaying ? <Pause size={18} color="#000" /> : <Play size={18} color="#000" style={{ marginLeft: '2px' }} />}
          </button>
        </div>
      </div>

      {/* Center: Controls & Seekbar */}
      <div className="player-bar-center">
        <div className="player-bar-buttons">
          <button className={`btn-icon ${shuffle ? 'active' : ''}`} onClick={handleToggleShuffle} aria-label="Toggle shuffle" title="Shuffle (S)">
            <Shuffle size={18} />
          </button>
          <button className="btn-icon" onClick={handlePrev} aria-label="Previous track" title="Previous">
            <SkipBack size={20} />
          </button>
          <button className="btn-play" onClick={handlePlayToggle} aria-label={isPlaying ? 'Pause' : 'Play'} title="Play / Pause (Space)">
            {isPlaying ? <Pause size={20} color="#000" /> : <Play size={20} color="#000" style={{ marginLeft: '2px' }} />}
          </button>
          <button className="btn-icon" onClick={handleNext} aria-label="Next track" title="Next">
            <SkipForward size={20} />
          </button>
          <button className={`btn-icon ${repeat !== 'off' ? 'active' : ''}`} onClick={handleToggleRepeat} aria-label="Toggle repeat" title={`Repeat: ${repeat} (R)`}>
            <Repeat size={18} />
          </button>
        </div>

        <div className="player-bar-seek">
          <span className="player-bar-time">{formatTime(currentTime)}</span>
          <input
            type="range"
            min="0"
            max={seekMax}
            value={Math.min(currentTime, seekMax)}
            onChange={handleSeek}
            style={{ '--progress': `${progressPercent}%` }}
            aria-label="Seek"
            title="Seek (Left / Right arrows)"
          />
          <span className="player-bar-time">{formatTime(duration)}</span>
        </div>

        <div className="player-bar-stream" role="status">
          {streamState.resolving && <span>Loading full audio&hellip;</span>}
          {!streamState.resolving && streamState.provider && (
            <span style={{ color: '#1db954' }}>Full audio &middot; {streamState.provider}</span>
          )}
          {!streamState.resolving && !streamState.provider && currentTrack?.previewOnly && (
            <span style={{ color: '#eab308' }}>Preview only (30s) &mdash; no full-length source found</span>
          )}
          {!streamState.resolving && !streamState.provider && !currentTrack?.previewOnly && currentTrack?.fullLength && (
            <span>Full audio &middot; direct source</span>
          )}
        </div>
      </div>

      {/* Right: Volume & Lyrics Button */}
      <div className="player-bar-actions">
        <button
          className="btn-glass"
          onClick={handleQueueTrigger}
          title={`Up Next (${queueCount} track${queueCount === 1 ? '' : 's'})`}
          style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '6px 12px', position: 'relative' }}
        >
          <ListMusic size={16} color="var(--text-muted)" />
          <span className="player-bar-queue-label">Up Next</span>
          {queueCount > 0 && (
            <span style={{ fontSize: '11px', fontWeight: 'bold', color: '#1db954', minWidth: '16px' }}>{queueCount}</span>
          )}
        </button>

        <button
          className={`btn-glass ${showLyrics ? 'active' : ''}`}
          onClick={handleLyricsTrigger}
          disabled={!hasTrack}
          title={hasTrack ? undefined : 'Play a track to see its lyrics'}
          style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '6px 12px', background: showLyrics ? 'rgba(29, 185, 84, 0.2)' : undefined, borderColor: showLyrics ? '#1db954' : undefined }}
        >
          <Mic2 size={16} color={showLyrics ? '#1db954' : 'var(--text-muted)'} />
          <span style={{ fontSize: '12px', color: showLyrics ? '#1db954' : 'var(--text-main)' }}>Lyrics</span>
        </button>

        <div className="player-bar-volume">
          <button className="btn-icon" onClick={handleToggleMute} aria-label={isMuted ? 'Unmute' : 'Mute'} title={isMuted ? 'Unmute (M)' : 'Mute (M)'}>
            {isMuted ? <VolumeX size={18} /> : <Volume2 size={18} />}
          </button>
          <input
            type="range"
            min="0"
            max="1"
            step="0.01"
            value={isMuted ? 0 : volume}
            onChange={handleVolumeChange}
            aria-label="Volume"
          />
        </div>
      </div>
    </div>
  );
}