import React, { useEffect, useState } from 'react';
import { Music, Trash2, X } from 'lucide-react';
import { audioPlayer } from '../services/audioPlayer';

export default function QueuePanel({ onClose }) {
  const [queue, setQueue] = useState(() => audioPlayer.getUpNext());

  useEffect(() => {
    const unsubscribe = audioPlayer.subscribe((event, payload) => {
      if (event === 'queuechange') {
        setQueue(payload?.upNext || []);
      }
    });
    return unsubscribe;
  }, []);

  const handlePlay = (index) => {
    audioPlayer.playFromQueue(index);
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
      <div className="glass-strong queue-panel" onClick={(e) => e.stopPropagation()}>
        <div className="queue-panel-header">
          <h3 className="queue-panel-title">Up Next</h3>
          <button className="btn-icon" onClick={onClose} aria-label="Close queue">
            <X size={18} />
          </button>
        </div>

        {queue.length === 0 ? (
          <div className="queue-panel-empty">
            <Music size={40} color="var(--text-muted)" />
            <span>No tracks in queue</span>
          </div>
        ) : (
          <>
            <div className="queue-panel-list">
              {queue.map((track, index) => (
                <div key={`${track.id}-${index}`} className="queue-panel-row">
                  {track.cover ? (
                    <img src={track.cover} alt="" className="queue-panel-cover" />
                  ) : (
                    <div className="queue-panel-cover queue-panel-cover-empty">
                      <Music size={20} color="var(--text-muted)" />
                    </div>
                  )}
                  <div className="queue-panel-meta">
                    <span className="queue-panel-track-title">{track.title}</span>
                    <span className="queue-panel-track-artist">{track.artist}</span>
                  </div>
                  <button
                    className="btn-icon btn-icon-sm"
                    onClick={() => handlePlay(index)}
                    aria-label={`Play ${track.title}`}
                    title="Play now"
                  >
                    <Music size={16} />
                  </button>
                  <button
                    className="btn-icon btn-icon-sm"
                    onClick={() => handleRemove(index)}
                    aria-label={`Remove ${track.title} from queue`}
                    title="Remove"
                  >
                    <Trash2 size={16} />
                  </button>
                </div>
              ))}
            </div>
            <div className="queue-panel-footer">
              <button className="btn-glass" onClick={handleClearAll}>
                Clear queue
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
