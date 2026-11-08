import React, { useCallback, useEffect, useState } from 'react';
import { ExternalLink, Heart, ListMusic, Mic2, Music, Pause, Play, Repeat, Shuffle, SkipBack, SkipForward, Volume2, VolumeX } from 'lucide-react';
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
          break;
        case 'trackchange':
          setCurrentTrack(payload);
          setIsPlaying(audioPlayer.isPlaying);
          setCurrentTime(audioPlayer.getCurrentTime());
          setDuration(audioPlayer.getEffectiveDuration());
          setStreamState({ resolving: false, provider: payload?.resolvedProvider || null, reason: null });
          break;
        case 'loadedmetadata':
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
    <div className="glass player-bar">
      {/* Left: Track Info */}
      <div className="player-bar-track">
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
        <div className="player-bar-track-actions">
          <button
            className={`btn-icon btn-icon-sm${isLiked ? ' active' : ''}`}
            onClick={handleToggleLiked}
            disabled={!hasTrack}
            aria-pressed={isLiked}
            aria-label={isLiked ? 'Remove from Liked Songs' : 'Add to Liked Songs'}
            title={isLiked ? 'Remove from Liked Songs' : 'Add to Liked Songs'}
          >
            <Heart size={16} fill={isLiked ? 'currentColor' : 'none'} />
          </button>
          <button
            className="btn-icon btn-icon-sm"
            onClick={handleOpenExternal}
            disabled={!currentTrack?.sourcePageUrl}
            aria-label="Open source page in browser"
            title={currentTrack?.sourcePageUrl ? 'Open source page in browser' : 'No source page for this track'}
          >
            <ExternalLink size={15} />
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
          onClick={onToggleQueue}
          title={`Up Next (${queueCount} track${queueCount === 1 ? '' : 's'})`}
          style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '6px 12px', position: 'relative' }}
        >
          <ListMusic size={16} color="var(--text-muted)" />
          {queueCount > 0 && (
            <span style={{ fontSize: '11px', fontWeight: 'bold', color: '#1db954', minWidth: '16px' }}>{queueCount}</span>
          )}
        </button>

        <button
          className={`btn-glass ${showLyrics ? 'active' : ''}`}
          onClick={onToggleLyrics}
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