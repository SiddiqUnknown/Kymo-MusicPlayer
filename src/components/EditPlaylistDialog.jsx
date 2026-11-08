import React, { useEffect, useRef, useState } from 'react';
import { Pencil, X } from 'lucide-react';
import { PLAYLIST_DESCRIPTION_MAX, PLAYLIST_NAME_MAX } from '../services/library';

const ERROR_TEXT = {
  'name-required': 'Give the playlist a name.',
  'name-too-long': `Keep the name under ${PLAYLIST_NAME_MAX} characters.`,
  'description-too-long': `Keep the description under ${PLAYLIST_DESCRIPTION_MAX} characters.`,
  'playlist-not-found': 'That playlist no longer exists.',
  'no-changes': 'Nothing to save yet.'
};

/**
 * Rename-and-describe dialog for an existing playlist. Enter submits, Escape and
 * the overlay cancel, and focus lands in the name field so it can be edited
 * straight away.
 */
export default function EditPlaylistDialog({ playlist, onSave, onClose }) {
  const [name, setName] = useState(playlist?.name || '');
  const [description, setDescription] = useState(playlist?.description || '');
  const [error, setError] = useState(null);
  const nameRef = useRef(null);

  useEffect(() => {
    nameRef.current?.focus();
    nameRef.current?.select();
    const onKeyDown = (event) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const submit = (event) => {
    event.preventDefault();
    // A rejected edit keeps the dialog open with the reason shown.
    const result = onSave({ name, description });
    if (result?.error) setError(result.error);
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="glass-strong animate-fadeIn create-playlist-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="edit-playlist-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="create-playlist-head">
          <div className="create-playlist-heading">
            <Pencil size={18} color="var(--accent-color)" />
            <h3 id="edit-playlist-title">Edit Playlist</h3>
          </div>
          <button className="btn-icon" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>

        <form onSubmit={submit} className="create-playlist-form">
          <label className="create-playlist-label" htmlFor="edit-playlist-name">Playlist name</label>
          <input
            id="edit-playlist-name"
            ref={nameRef}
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

          <label className="create-playlist-label" htmlFor="edit-playlist-description">Description</label>
          <textarea
            id="edit-playlist-description"
            className="edit-playlist-description"
            value={description}
            rows={3}
            maxLength={PLAYLIST_DESCRIPTION_MAX}
            placeholder="What is this playlist for?"
            onChange={(event) => {
              setDescription(event.target.value);
              if (error) setError(null);
            }}
          />

          {error && <p className="create-playlist-error">{ERROR_TEXT[error] || 'That edit could not be saved.'}</p>}

          <div className="create-playlist-actions">
            <button type="button" className="btn-glass" onClick={onClose}>Cancel</button>
            <button type="submit" className="btn-primary">Save Changes</button>
          </div>
        </form>
      </div>
    </div>
  );
}