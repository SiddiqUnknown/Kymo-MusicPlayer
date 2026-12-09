import React, { useEffect, useRef } from 'react';
import {
  Download,
  Link2,
  ListPlus,
  Loader2,
  MoreHorizontal,
  Pencil,
  Play,
  RefreshCw,
  Trash2
} from 'lucide-react';
import { LIKED_SONGS_ID } from '../services/library';

export default function PlaylistHeaderActions({
  selectedPlaylist,
  playableCount = 0,
  songCount = 0,
  offlineProgress = null,
  sharingPlaylistId = null,
  resyncingPlaylistId = null,
  menuOpen = false,
  onMenuOpenChange,
  onPlayAll,
  onAddLinks,
  onDownload,
  onCopyLink,
  onEdit,
  onSync,
  onDelete,
  onClear
}) {
  const wrapRef = useRef(null);
  const moreButtonRef = useRef(null);

  useEffect(() => {
    if (!menuOpen) return undefined;

    const handlePointerDown = (event) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target)) {
        onMenuOpenChange?.(false);
      }
    };

    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onMenuOpenChange?.(false);
        moreButtonRef.current?.focus();
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [menuOpen, onMenuOpenChange]);

  const isSharing = Boolean(selectedPlaylist?.id) && sharingPlaylistId === selectedPlaylist.id;
  const isSyncing = Boolean(selectedPlaylist?.id) && resyncingPlaylistId === selectedPlaylist.id;
  const canDelete = Boolean(selectedPlaylist && selectedPlaylist.id !== LIKED_SONGS_ID);
  const canClear = Boolean(selectedPlaylist && selectedPlaylist.id === LIKED_SONGS_ID && songCount > 0);

  const runMenuAction = (action) => {
    onMenuOpenChange?.(false);
    action?.();
  };

  return (
    <div className="playlist-actions-wrap" ref={wrapRef}>
      <div className="playlist-actions-row">
        <button
          type="button"
          className="btn-primary playlist-play-all"
          disabled={playableCount === 0}
          onClick={() => runMenuAction(onPlayAll)}
        >
          <Play size={16} fill="currentColor" aria-hidden="true" />
          <span>Play all</span>
        </button>

        <button
          type="button"
          className="btn-glass playlist-action-icon-btn"
          disabled={!selectedPlaylist}
          onClick={() => runMenuAction(onAddLinks)}
          aria-label="Add links"
          title="Add YouTube or Spotify links to this playlist"
        >
          <ListPlus size={19} aria-hidden="true" />
        </button>

        <button
          type="button"
          className="btn-glass playlist-action-icon-btn"
          disabled={playableCount === 0 || offlineProgress !== null}
          onClick={() => runMenuAction(onDownload)}
          aria-label={offlineProgress ? `Downloading ${offlineProgress.percent}%` : 'Download playlist for offline mode'}
          title={
            offlineProgress
              ? `Downloading ${offlineProgress.done} of ${offlineProgress.total}`
              : 'Download this playlist so it plays without a connection'
          }
        >
          {offlineProgress
            ? <Loader2 size={18} className="is-spinning" aria-hidden="true" />
            : <Download size={19} aria-hidden="true" />}
        </button>

        <button
          ref={moreButtonRef}
          type="button"
          className={`btn-glass playlist-action-icon-btn playlist-more-trigger${menuOpen ? ' is-active' : ''}`}
          onClick={() => onMenuOpenChange?.((prev) => !prev)}
          aria-label="More playlist options"
          aria-expanded={menuOpen}
          aria-haspopup="menu"
          aria-controls="playlist-more-menu"
        >
          <MoreHorizontal size={19} aria-hidden="true" />
        </button>
      </div>

      {offlineProgress && (
        <p className="playlist-actions-progress" role="status">
          Downloading {offlineProgress.percent}%
          {offlineProgress.total > 0 ? ` (${offlineProgress.done}/${offlineProgress.total})` : ''}
        </p>
      )}

      {menuOpen && (
        <div id="playlist-more-menu" className="playlist-more-menu" role="menu">
          <button
            type="button"
            role="menuitem"
            className="playlist-more-item"
            disabled={!selectedPlaylist || Boolean(sharingPlaylistId) || songCount === 0}
            onClick={() => runMenuAction(onCopyLink)}
          >
            {isSharing
              ? <Loader2 size={17} className="is-spinning" aria-hidden="true" />
              : <Link2 size={17} aria-hidden="true" />}
            <span>{isSharing ? 'Sharing...' : 'Copy link'}</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="playlist-more-item"
            disabled={!selectedPlaylist}
            onClick={() => runMenuAction(onEdit)}
          >
            <Pencil size={17} aria-hidden="true" />
            <span>Edit</span>
          </button>

          {selectedPlaylist?.sourceUrl && (
            <button
              type="button"
              role="menuitem"
              className="playlist-more-item"
              disabled={isSyncing}
              onClick={() => runMenuAction(onSync)}
            >
              <RefreshCw size={17} className={isSyncing ? 'is-spinning' : ''} aria-hidden="true" />
              <span>{isSyncing ? 'Syncing...' : 'Sync'}</span>
            </button>
          )}

          {canDelete && (
            <button
              type="button"
              role="menuitem"
              className="playlist-more-item playlist-more-item-danger"
              onClick={() => runMenuAction(onDelete)}
            >
              <Trash2 size={17} aria-hidden="true" />
              <span>Delete playlist</span>
            </button>
          )}

          {canClear && (
            <button
              type="button"
              role="menuitem"
              className="playlist-more-item playlist-more-item-danger"
              onClick={() => runMenuAction(onClear)}
            >
              <Trash2 size={17} aria-hidden="true" />
              <span>Clear songs</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
