import React, { useEffect, useRef, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { PLAYLIST_NAME_MAX } from '../services/library';

/**
 * Create-playlist dialog. Enter submits, Escape and the overlay cancel, and
 * focus lands in the field so the name can be typed straight away.
 */
export default function CreatePlaylistDialog({ onCreate, onClose }) {
  const [name, setName] = useState('');
  const [error, setError] = useState(null);
  const inputRef = useRef(null);

  useEffect(() => {
    inputRef.current?.focus();
    const onKeyDown = (event) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const submit = (event) => {
    event.preventDefault();
    const result = onCreate(name);
    // A rejected name keeps the dialog open with the reason shown.
    if (result?.error) setError(result.error);
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="glass-strong animate-fadeIn create-playlist-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="create-playlist-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="create-playlist-head">
          <div className="create-playlist-heading">
            <Plus size={18} color="var(--accent-color)" />
            <h3 id="create-playlist-title">New Playlist</h3>
          </div>
          <button className="btn-icon" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>

        <form onSubmit={submit} className="create-playlist-form">
          <label className="create-playlist-label" htmlFor="create-playlist-name">Playlist name</label>
          <input
            id="create-playlist-name"
            ref={inputRef}
            type="text"
            value={name}
            maxLength={PLAYLIST_NAME_MAX}
            placeholder="e.g. Late night drives"
            onChange={(event) => {
              setName(event.target.value);
              if (error) setError(null);
            }}
            aria-invalid={Boolean(error)}
          />

          {error && (
            <p className="create-playlist-error">
              {error === 'name-required' ? 'Give the playlist a name.' : `Keep the name under ${PLAYLIST_NAME_MAX} characters.`}
            </p>
          )}

          <div className="create-playlist-actions">
            <button type="button" className="btn-glass" onClick={onClose}>Cancel</button>
            <button type="submit" className="btn-primary">Create Playlist</button>
          </div>
        </form>
      </div>
    </div>
  );
}