import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Download, ListEnd, ListPlus, Loader2, Trash2, Link2 } from 'lucide-react';

const MENU_WIDTH = 240;
const GAP = 6;
const EDGE = 8;

// The row's "..." menu.
//
// Portal + fixed positioning for the same reason AddToPlaylistMenu needs it:
// .app-view scrolls and .song-row is content-visibility'd, so an absolutely
// positioned dropdown is clipped for the lower rows. "Add to playlist..." hands
// off to that menu rather than growing a second playlist picker here.
export default function TrackMenu({ anchor, track, canRemove, isOffline, isDownloading = false, onAddToQueue, onOpenPlaylistPicker, onRemove, onCopyLink, onDownload, onRemoveDownload, onClose }) {
  const [flipped, setFlipped] = useState(false);
  const ref = useRef(null);

  useEffect(() => {
    const onPointerDown = (event) => {
      // The trigger owns its own open/close toggle, which runs on click, so
      // closing here first would immediately re-open it.
      if (event.target.closest?.('.song-menu-trigger, .song-menu-backdrop')) return;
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

  useLayoutEffect(() => {
    if (!anchor || !ref.current) return;
    const height = ref.current.getBoundingClientRect().height;
    setFlipped(anchor.bottom + height + GAP > window.innerHeight);
  }, [anchor]);

  if (!anchor) return null;

  const choose = (run) => {
    run();
    onClose();
  };

  const left = Math.max(EDGE, Math.min(anchor.right - MENU_WIDTH, window.innerWidth - MENU_WIDTH - EDGE));
  const style = {
    left: `${left}px`,
    ...(flipped
      ? { bottom: `${Math.round(window.innerHeight - anchor.top + GAP)}px` }
      : { top: `${Math.round(anchor.bottom + GAP)}px` })
  };

  const content = (
    <>
      <div
        className="song-menu-backdrop"
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
        aria-hidden="true"
      />
      <div className="song-menu" role="menu" aria-label={`Options for ${track.title}`} ref={ref} style={style}>
        <button className="song-menu-item" role="menuitem" onClick={() => choose(() => onAddToQueue(track))}>
          <span className="song-menu-icon"><ListEnd size={16} /></span>
          <span className="song-menu-name">Add to queue</span>
        </button>
        <button className="song-menu-item" role="menuitem" onClick={() => onOpenPlaylistPicker(track, anchor)}>
          <span className="song-menu-icon"><ListPlus size={16} /></span>
          <span className="song-menu-name">Add to playlist&hellip;</span>
        </button>
        {!isOffline && isDownloading && (
          <button className="song-menu-item" role="menuitem" disabled aria-disabled="true">
            <span className="song-menu-icon"><Loader2 size={16} className="is-spinning" aria-hidden="true" /></span>
            <span className="song-menu-name">Downloading&hellip;</span>
          </button>
        )}
        {!isOffline && !isDownloading && onDownload && (
          <button className="song-menu-item" role="menuitem" onClick={() => choose(() => onDownload(track))}>
            <span className="song-menu-icon"><Download size={16} /></span>
            <span className="song-menu-name">Download for offline</span>
          </button>
        )}
        {isOffline && onRemoveDownload && (
          <button className="song-menu-item" role="menuitem" onClick={() => choose(() => onRemoveDownload(track))}>
            <span className="song-menu-icon"><Trash2 size={16} /></span>
            <span className="song-menu-name">Remove download</span>
          </button>
        )}
        {canRemove && (
          <button className="song-menu-item" role="menuitem" onClick={() => choose(() => onRemove(track))}>
            <span className="song-menu-icon"><Trash2 size={16} /></span>
            <span className="song-menu-name">Remove from this playlist</span>
          </button>
        )}
        <button className="song-menu-item" role="menuitem" onClick={() => choose(() => onCopyLink(track))}>
          <span className="song-menu-icon"><Link2 size={16} /></span>
          <span className="song-menu-name">Copy song link</span>
        </button>
      </div>
    </>
  );

  return createPortal(content, document.body);
}