import React, { memo, useCallback, useMemo, useRef, useState } from 'react';
import { ChevronLeft, Coffee, Download, Home, Search, Library, PlusSquare, Pencil, X } from 'lucide-react';
import PlayPulseLogo from './PlayPulseLogo';
import { playlistCover } from '../services/library';

// Memoized so typing in the search box or ticking the player does not
// reconcile the whole navigation tree.
function Sidebar({ playlists = [], playlistsLoaded = true, currentView, selectedPlaylist, onNavigate, onShowImportModal, onShowDonateModal, onDeletePlaylist, onEditPlaylist }) {
  const [isCollapsed, setIsCollapsed] = useState(false);
  const [sidebarQuery, setSidebarQuery] = useState('');
  const sidebarSearchRef = useRef(null);

  const handleToggleCollapse = useCallback(() => {
    setIsCollapsed(prev => !prev);
  }, []);

  const handleSearchBoxClick = useCallback(() => {
    setIsCollapsed(prev => {
      if (prev) {
        requestAnimationFrame(() => {
          sidebarSearchRef.current?.focus();
        });
        return false;
      }
      return prev;
    });
  }, []);

  const handleClearSidebarSearch = useCallback((event) => {
    event.stopPropagation();
    setSidebarQuery('');
    sidebarSearchRef.current?.focus();
  }, []);

  const handleNavigateHome = useCallback(() => onNavigate('home'), [onNavigate]);
  const handleNavigateSearch = useCallback(() => onNavigate('search'), [onNavigate]);
  const handleNavigateLibrary = useCallback(() => onNavigate('library'), [onNavigate]);
  const handleNavigateDownloads = useCallback(() => onNavigate('downloads'), [onNavigate]);

  const filteredPlaylists = useMemo(() => {
    const q = sidebarQuery.trim().toLowerCase();
    if (!q) return playlists;
    return playlists.filter(pl => (pl.name || '').toLowerCase().includes(q));
  }, [playlists, sidebarQuery]);

  return (
    <aside
      className={`glass sidebar${isCollapsed ? ' is-collapsed' : ''}`}
      aria-label="Main navigation"
      data-collapsed={isCollapsed ? 'true' : 'false'}
    >
      <button
        type="button"
        className="sidebar-toggle"
        onClick={handleToggleCollapse}
        aria-label={isCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
        aria-expanded={!isCollapsed}
        title={isCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
      >
        <ChevronLeft size={15} className="sidebar-toggle-icon" />
      </button>

      <div className="sidebar-inner">
        <div className="sidebar-header">
          <div className="sidebar-brand">
            <button className="sidebar-logo" onClick={handleNavigateHome} aria-label="Go to home" title="SiddTify Home">
              <PlayPulseLogo size={32} />
            </button>
            <div className="sidebar-brand-text sidebar-fade-item">
              <h2 className="sidebar-title">SiddTify</h2>
              <span className="sidebar-subtitle">Music workspace</span>
            </div>
          </div>
        </div>

        <div
          className="sidebar-search"
          onClick={handleSearchBoxClick}
          role={isCollapsed ? 'button' : undefined}
          data-tooltip={isCollapsed ? 'Search playlists' : undefined}
          tabIndex={isCollapsed ? 0 : -1}
          aria-label={isCollapsed ? 'Search playlists' : undefined}
        >
          <span className="sidebar-search-icon-slot">
            <Search size={16} className="sidebar-search-icon" />
          </span>
          <div className="sidebar-search-body sidebar-fade-item">
            <input
              ref={sidebarSearchRef}
              type="text"
              className="sidebar-search-input"
              placeholder="Search playlists..."
              value={sidebarQuery}
              onChange={e => setSidebarQuery(e.target.value)}
              tabIndex={isCollapsed ? -1 : 0}
              aria-label="Filter playlists"
            />
            {sidebarQuery ? (
              <button
                type="button"
                className="sidebar-search-clear"
                onClick={handleClearSidebarSearch}
                aria-label="Clear playlist search"
                tabIndex={isCollapsed ? -1 : 0}
              >
                <X size={12} />
              </button>
            ) : (
              <span className="sidebar-search-kbd">/</span>
            )}
          </div>
        </div>

        <nav className="sidebar-nav">
          <div className="sidebar-section-head" aria-hidden="true">
            <span className="sidebar-section-label sidebar-fade-item">MAIN</span>
            <span className="sidebar-section-line" />
          </div>
          <SidebarBtn icon={Home} label="Home" active={currentView === 'home'} onClick={handleNavigateHome} />
          <SidebarBtn icon={Search} label="Search" active={currentView === 'search'} onClick={handleNavigateSearch} />
          <SidebarBtn icon={Library} label="Your Library" active={currentView === 'library'} onClick={handleNavigateLibrary} />
          <SidebarBtn icon={Download} label="Downloads" active={currentView === 'downloads'} onClick={handleNavigateDownloads} />
        </nav>

        <div className="sidebar-expanded-content sidebar-fade-item" aria-hidden={isCollapsed}>
          <hr className="sidebar-divider" />

          <div className="sidebar-import">
            <button
              className="btn-primary sidebar-import-button"
              onClick={onShowImportModal}
              tabIndex={isCollapsed ? -1 : 0}
            >
              <PlusSquare size={16} />
              <span>Import Playlist</span>
            </button>
          </div>

          <div className="sidebar-playlists">
            <span className="sidebar-heading">PLAYLISTS</span>

            {filteredPlaylists.map(pl => (
              <PlaylistRow
                key={pl.id}
                playlist={pl}
                isActive={currentView === 'playlist' && selectedPlaylist?.id === pl.id}
                onSelect={onNavigate}
                onDelete={onDeletePlaylist}
                onEdit={onEditPlaylist}
              />
            ))}

            {playlists.length === 0 && playlistsLoaded && (
              <span className="sidebar-empty">No playlists yet</span>
            )}

            {playlists.length > 0 && filteredPlaylists.length === 0 && (
              <span className="sidebar-empty">No matching playlists</span>
            )}
          </div>

          {onShowDonateModal && (
            <div className="sidebar-donate">
              <button
                type="button"
                className="btn-glass sidebar-donate-button"
                onClick={onShowDonateModal}
                tabIndex={isCollapsed ? -1 : 0}
              >
                <Coffee size={15} />
                <span>Support SiddTify</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </aside>
  );
}

const PlaylistRow = memo(function PlaylistRow({ playlist, isActive, onSelect, onDelete, onEdit }) {
  const handleSelect = useCallback(() => {
    onSelect('playlist', playlist);
  }, [onSelect, playlist]);
  const cover = playlistCover(playlist);
  const handleDelete = useCallback((event) => {
    event.stopPropagation();
    onDelete(playlist.id);
  }, [onDelete, playlist.id]);
  const handleEdit = useCallback((event) => {
    event.stopPropagation();
    onEdit(playlist);
  }, [onEdit, playlist]);

  return (
    <div
      className={`playlist-row${isActive ? ' is-active' : ''}`}
      onClick={handleSelect}
      aria-current={isActive ? 'true' : undefined}
    >
      {cover
        ? <img src={cover} alt="" className="playlist-row-cover" loading="lazy" decoding="async" />
        : <span className="playlist-row-cover playlist-row-cover-empty" />}
      <span className="playlist-row-name">{playlist.name}</span>
      <button
        className="playlist-edit"
        aria-label={`Edit ${playlist.name}`}
        title="Edit Playlist"
        onClick={handleEdit}
      >
        <Pencil size={13} />
      </button>
      <button
        className="playlist-del"
        aria-label={`Delete ${playlist.name}`}
        title="Delete Playlist"
        onClick={handleDelete}
      >
        &times;
      </button>
    </div>
  );
});

const SidebarBtn = memo(function SidebarBtn({ icon: Icon, label, active, onClick }) {
  return (
    <button
      className={`sidebar-btn${active ? ' is-active' : ''}`}
      onClick={onClick}
      aria-current={active ? 'true' : undefined}
      aria-label={label}
      data-tooltip={label}
    >
      <span className="sidebar-btn-icon">
        <Icon size={18} />
      </span>
      <span className="sidebar-btn-label sidebar-fade-item">{label}</span>
    </button>
  );
});

export default memo(Sidebar);