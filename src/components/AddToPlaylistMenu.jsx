import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, Heart, ListMusic } from 'lucide-react';

const MENU_WIDTH = 240;
const GAP = 6;
const EDGE = 8;

// Two levels: the common destinations first, then the user's own playlists.
//
// Rendered through a portal on <body> and positioned against the button's
// viewport rect. Inside the list it was clipped: .app-view is a scroll
// container and .song-row carries content-visibility, so an absolutely
// positioned dropdown was cut off for the lower rows - and no z-index value
// can escape an overflow clip, only leaving the clip chain can.
export default function AddToPlaylistMenu({ anchor, track, playlists, onAddToLiked, onAddToPlaylist, onClose }) {
  const [level, setLevel] = useState('root');
  const [flipped, setFlipped] = useState(false);
  const ref = useRef(null);

  useEffect(() => {
    const onPointerDown = (event) => {
      // The add button owns its own open/close toggle, which runs on click.
      // Closing here first would make that toggle re-open it immediately.
      if (event.target.closest?.('.song-add, .song-menu-backdrop')) return;
      if (!ref.current?.contains(event.target)) onClose();
    };
    const onKeyDown = (event) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [onClose]);

  // Flip above the button when there is no room below.
  useLayoutEffect(() => {
    if (!anchor || !ref.current) return;
    const height = ref.current.getBoundingClientRect().height;
    setFlipped(anchor.bottom + height + GAP > window.innerHeight);
  }, [anchor, level]);

  const choose = useCallback((run) => {
    run();
    onClose();
  }, [onClose]);

  if (!anchor) return null;

  const left = Math.max(EDGE, Math.min(anchor.right - MENU_WIDTH, window.innerWidth - MENU_WIDTH - EDGE));
  const style = {
    left: `${left}px`,
    ...(flipped
      ? { bottom: `${Math.round(window.innerHeight - anchor.top + GAP)}px` }
      : { top: `${Math.round(anchor.bottom + GAP)}px` })
  };

  const content = level === 'playlists' ? (
    <div className="song-menu" role="menu" aria-label="Choose a playlist" ref={ref} style={style}>
      <button className="song-menu-back" onClick={() => setLevel('root')} aria-label="Back to add options">
        <ChevronLeft size={14} />
        <span>Add to playlist</span>
      </button>
      {playlists.length === 0 && <span className="song-menu-empty">No playlists yet</span>}
      {playlists.map((playlist) => (
        <button
          key={playlist.id}
          className="song-menu-item"
          role="menuitem"
          onClick={() => choose(() => onAddToPlaylist(playlist.id, track))}
        >
          {playlist.cover
            ? <img src={playlist.cover} alt="" className="song-menu-cover" />
            : <span className="song-menu-cover song-menu-cover-empty" />}
          <span className="song-menu-name">{playlist.name}</span>
        </button>
      ))}
    </div>
  ) : (
    <div className="song-menu" role="menu" aria-label="Add to" ref={ref} style={style}>
      <button
        className="song-menu-item"
        role="menuitem"
        onClick={() => choose(() => onAddToLiked(track))}
      >
        <span className="song-menu-icon"><Heart size={16} /></span>
        <span className="song-menu-name">Liked Songs</span>
      </button>
      <button className="song-menu-item" role="menuitem" onClick={() => setLevel('playlists')}>
        <span className="song-menu-icon"><ListMusic size={16} /></span>
        <span className="song-menu-name">Add to Playlist&hellip;</span>
      </button>
    </div>
  );

  return createPortal(
    <>
      <div
        className="song-menu-backdrop"
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
        aria-hidden="true"
      />
      {content}
    </>,
    document.body
  );
}