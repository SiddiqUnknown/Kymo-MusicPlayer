import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Music, Trash2, X } from 'lucide-react';
import { audioPlayer } from '../services/audioPlayer';

export default function QueuePanel({ onClose }) {
  const [queue, setQueue] = useState(() => audioPlayer.getUpNext());
  const rowRefs = useRef(new Map());

  useEffect(() => {
    const unsubscribe = audioPlayer.subscribe((event, payload) => {
      if (event === 'queuechange' || event === 'restore') {
        setQueue(payload?.upNext || audioPlayer.getUpNext());
      }
    });
    return unsubscribe;
  }, []);

  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const keyedQueue = useMemo(() => {
    const counts = new Map();
    return queue.map((track) => {
      const base = track?.id || `${track?.title || ''}|${track?.artist || ''}`;
      const seen = counts.get(base) || 0;
      counts.set(base, seen + 1);
      return { track, key: `${base}#${seen}` };
    });
  }, [queue]);

  const focusSiblingAfterBoundaryMove = (rowKey, preferredAction) => {
    const run = () => {
      const rowEl = rowRefs.current.get(rowKey);
      const target = rowEl?.querySelector(
        `[data-queue-action="${preferredAction}"]:not(:disabled), .queue-panel-track-btn`
      );
      target?.focus();
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(run);
    } else {
      setTimeout(run, 0);
    }
  };

  const handlePlay = (index) => {
    audioPlayer.playFromQueue(index);
  };

  const handleMoveUp = (index, rowKey) => {
    const targetIndex = index - 1;
    const moved = audioPlayer.moveInQueue(index, targetIndex);
    if (moved && targetIndex === 0) {
      focusSiblingAfterBoundaryMove(rowKey, 'down');
    }
  };

  const handleMoveDown = (index, rowKey) => {
    const targetIndex = index + 1;
    const moved = audioPlayer.moveInQueue(index, targetIndex);
    if (moved && targetIndex === queue.length - 1) {
      focusSiblingAfterBoundaryMove(rowKey, 'up');
    }
  };

  const handleRemove = (index) => {
    audioPlayer.removeFromQueue(index);
  };

  const handleClearAll = () => {
    if (window.confirm('Clear all queued tracks?')) {
      audioPlayer.clearQueue();
    }
  };

  return (
    <div className="queue-panel-overlay" onClick={onClose}>
      <div className="glass-strong queue-panel" role="dialog" aria-modal="true" aria-label="Up Next queue" onClick={(e) => e.stopPropagation()}>
        <div className="queue-panel-header">
          <h3 className="queue-panel-title">Up Next</h3>
          <button type="button" className="btn-icon" onClick={onClose} aria-label="Close queue">
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        {queue.length === 0 ? (
          <div className="queue-panel-empty">
            <Music size={40} color="var(--text-muted)" aria-hidden="true" />
            <span>No tracks in queue</span>
          </div>
        ) : (
          <>
            <div className="queue-panel-list">
              {keyedQueue.map(({ track, key }, index) => (
                <div
                  key={key}
                  ref={(el) => {
                    if (el) rowRefs.current.set(key, el);
                    else rowRefs.current.delete(key);
                  }}
                  className="queue-panel-row"
                >
                  <button
                    type="button"
                    className="queue-panel-track-btn"
                    onClick={() => handlePlay(index)}
                    aria-label={`Play ${track.title}`}
                    title="Play now"
                  >
                    {track.cover ? (
                      <img src={track.cover} alt="" className="queue-panel-cover" />
                    ) : (
                      <div className="queue-panel-cover queue-panel-cover-empty">
                        <Music size={20} color="var(--text-muted)" aria-hidden="true" />
                      </div>
                    )}
                    <div className="queue-panel-meta">
                      <span className="queue-panel-track-title">{track.title}</span>
                      <span className="queue-panel-track-artist">{track.artist}</span>
                    </div>
                  </button>
                  <div className="queue-panel-actions">
                    <button
                      type="button"
                      className="btn-icon btn-icon-sm"
                      data-queue-action="up"
                      onClick={() => handleMoveUp(index, key)}
                      disabled={index === 0}
                      aria-label={`Move ${track.title} up in queue`}
                      title="Move up"
                    >
                      <ChevronUp size={16} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="btn-icon btn-icon-sm"
                      data-queue-action="down"
                      onClick={() => handleMoveDown(index, key)}
                      disabled={index === queue.length - 1}
                      aria-label={`Move ${track.title} down in queue`}
                      title="Move down"
                    >
                      <ChevronDown size={16} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="btn-icon btn-icon-sm"
                      onClick={() => handleRemove(index)}
                      aria-label={`Remove ${track.title} from queue`}
                      title="Remove"
                    >
                      <Trash2 size={16} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
            <div className="queue-panel-footer">
              <button type="button" className="btn-glass" onClick={handleClearAll}>
                Clear queue
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
