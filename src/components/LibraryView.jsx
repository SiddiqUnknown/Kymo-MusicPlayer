import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpDown,
  Heart,
  LayoutGrid,
  Link2,
  List,
  Music,
  Plus,
  Search,
  X
} from 'lucide-react';
import { LIKED_SONGS_ID, playlistCover } from '../services/library';

const FILTER_OPTIONS = [
  { id: 'all', label: 'All' },
  { id: 'imported', label: 'Imported' },
  { id: 'downloaded', label: 'Downloaded' }
];

const SORT_OPTIONS = [
  { id: 'recent', label: 'Recently played' },
  { id: 'added', label: 'Recently added' },
  { id: 'alpha', label: 'Alphabetical' }
];

const DEFAULT_LIKED_PLAYLIST = {
  id: LIKED_SONGS_ID,
  name: 'Liked Songs',
  description: 'Your favorite tracks',
  songs: []
};

function isImportedPlaylist(playlist) {
  return Boolean(
    playlist?.sourceUrl
    || playlist?.importedVia
    || (playlist?.source && playlist.source !== 'local')
  );
}

function hasDownloadedTrack(playlist, offlineIds) {
  if (!offlineIds || offlineIds.size === 0) return false;
  return Array.isArray(playlist?.songs)
    && playlist.songs.some((song) => Boolean(song?.id) && offlineIds.has(song.id));
}

function matchesSearchQuery(playlist, normalizedQuery) {
  if (!normalizedQuery) return true;
  const name = String(playlist?.name || '').toLowerCase();
  const description = String(playlist?.description || '').toLowerCase();
  return name.includes(normalizedQuery) || description.includes(normalizedQuery);
}

function buildPlayedRecencyMap(playedEntries) {
  const recency = new Map();
  if (!Array.isArray(playedEntries)) return recency;
  playedEntries.forEach((entry, index) => {
    if (!entry?.id) return;
    const at = Number(entry.at);
    // Prefer explicit timestamp when available; otherwise use array order (newest last).
    const score = Number.isFinite(at) && at > 0 ? at : index + 1;
    const prev = recency.get(entry.id) || 0;
    if (score > prev) recency.set(entry.id, score);
  });
  return recency;
}

function latestPlaylistPlayScore(playlist, playedRecency) {
  if (!playedRecency.size || !Array.isArray(playlist?.songs)) return 0;
  let best = 0;
  for (const song of playlist.songs) {
    if (!song?.id) continue;
    const score = playedRecency.get(song.id) || 0;
    if (score > best) best = score;
  }
  return best;
}

function playlistAddedTimestamp(playlist) {
  const createdAt = Number(playlist?.createdAt);
  if (Number.isFinite(createdAt) && createdAt > 0) return createdAt;
  const match = typeof playlist?.id === 'string'
    ? /^imported-(\d+)-/.exec(playlist.id)
    : null;
  if (match) {
    const parsed = Number(match[1]);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

export default function LibraryView({
  playlists = [],
  offlineIds = new Set(),
  playedEntries = [],
  onOpenPlaylist,
  onCreatePlaylist,
  onImportLinks
}) {
  const [filter, setFilter] = useState('all');
  const [sortBy, setSortBy] = useState('recent');
  const [viewMode, setViewMode] = useState('grid');
  const [showSearch, setShowSearch] = useState(false);
  const [query, setQuery] = useState('');
  const [showAddMenu, setShowAddMenu] = useState(false);

  const searchInputRef = useRef(null);
  const addMenuRef = useRef(null);
  const addButtonRef = useRef(null);

  useEffect(() => {
    if (showSearch) {
      searchInputRef.current?.focus();
    }
  }, [showSearch]);

  useEffect(() => {
    if (!showAddMenu) return undefined;

    const handlePointerDown = (event) => {
      if (addMenuRef.current && !addMenuRef.current.contains(event.target)) {
        setShowAddMenu(false);
      }
    };
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setShowAddMenu(false);
        addButtonRef.current?.focus();
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [showAddMenu]);

  const normalizedQuery = query.trim().toLowerCase();

  const likedPlaylist = useMemo(
    () => playlists.find((pl) => pl?.id === LIKED_SONGS_ID) || null,
    [playlists]
  );

  const likedTarget = likedPlaylist || DEFAULT_LIKED_PLAYLIST;
  const likedCount = Array.isArray(likedTarget.songs) ? likedTarget.songs.length : 0;

  const showLikedCard = useMemo(() => {
    if (filter === 'imported') return false;
    if (filter === 'downloaded' && !hasDownloadedTrack(likedPlaylist, offlineIds)) {
      return false;
    }
    return matchesSearchQuery(likedTarget, normalizedQuery);
  }, [filter, likedPlaylist, likedTarget, normalizedQuery, offlineIds]);

  const playedRecency = useMemo(
    () => buildPlayedRecencyMap(playedEntries),
    [playedEntries]
  );

  const visiblePlaylists = useMemo(() => {
    const indexed = playlists
      .filter((pl) => pl && pl.id !== LIKED_SONGS_ID)
      .map((pl, index) => ({ pl, index }))
      .filter(({ pl }) => {
        if (filter === 'imported' && !isImportedPlaylist(pl)) return false;
        if (filter === 'downloaded' && !hasDownloadedTrack(pl, offlineIds)) return false;
        return matchesSearchQuery(pl, normalizedQuery);
      });

    if (sortBy === 'alpha') {
      return [...indexed]
        .sort((a, b) => (
          String(a.pl.name || '').localeCompare(String(b.pl.name || ''), undefined, { sensitivity: 'base' })
          || a.index - b.index
        ))
        .map(({ pl }) => pl);
    }

    if (sortBy === 'added') {
      return [...indexed]
        .sort((a, b) => (
          (playlistAddedTimestamp(b.pl) - playlistAddedTimestamp(a.pl))
          || b.index - a.index
        ))
        .map(({ pl }) => pl);
    }

    // 'recent': latest played song inside each playlist, falling back to original index.
    return [...indexed]
      .sort((a, b) => (
        (latestPlaylistPlayScore(b.pl, playedRecency) - latestPlaylistPlayScore(a.pl, playedRecency))
        || a.index - b.index
      ))
      .map(({ pl }) => pl);
  }, [playlists, filter, offlineIds, normalizedQuery, sortBy, playedRecency]);

  const activeSort = SORT_OPTIONS.find((option) => option.id === sortBy) || SORT_OPTIONS[0];
  const hasActiveFilterOrSearch = filter !== 'all' || normalizedQuery.length > 0;

  const handleToggleSearch = () => {
    setShowSearch((prev) => {
      if (prev) setQuery('');
      return !prev;
    });
  };

  const handleCycleSort = () => {
    const currentIndex = SORT_OPTIONS.findIndex((option) => option.id === sortBy);
    const nextOption = SORT_OPTIONS[(currentIndex + 1) % SORT_OPTIONS.length];
    setSortBy(nextOption.id);
  };

  const handleResetFilters = () => {
    setFilter('all');
    setQuery('');
  };

  return (
    <div className="app-view-body library-view">
      <div className="library-header">
        <h1 className="app-view-title">Your Library</h1>
        <div className="library-header-actions">
          <button
            type="button"
            className={`btn-icon library-header-icon-btn${showSearch ? ' is-active' : ''}`}
            onClick={handleToggleSearch}
            aria-label="Search library"
            aria-pressed={showSearch}
          >
            <Search size={20} aria-hidden="true" />
          </button>

          <div className="library-add-wrap" ref={addMenuRef}>
            <button
              ref={addButtonRef}
              type="button"
              className={`btn-icon library-header-icon-btn${showAddMenu ? ' is-active' : ''}`}
              onClick={() => setShowAddMenu((prev) => !prev)}
              aria-label="Create or import playlist"
              aria-expanded={showAddMenu}
              aria-haspopup="menu"
            >
              <Plus size={22} aria-hidden="true" />
            </button>

            {showAddMenu && (
              <div className="glass-strong library-add-menu" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  className="library-add-menu-item"
                  onClick={() => {
                    setShowAddMenu(false);
                    onCreatePlaylist?.();
                  }}
                >
                  <Plus size={16} aria-hidden="true" />
                  <span>New playlist</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="library-add-menu-item"
                  onClick={() => {
                    setShowAddMenu(false);
                    onImportLinks?.();
                  }}
                >
                  <Link2 size={16} aria-hidden="true" />
                  <span>Import links</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {showSearch && (
        <div className="library-search-bar">
          <Search size={16} className="library-search-icon" aria-hidden="true" />
          <input
            ref={searchInputRef}
            type="text"
            className="library-search-input"
            placeholder="Find in Your Library..."
            aria-label="Filter library playlists"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                if (query) {
                  setQuery('');
                } else {
                  setShowSearch(false);
                }
              }
            }}
          />
          {query && (
            <button
              type="button"
              className="btn-icon library-search-clear"
              onClick={() => {
                setQuery('');
                searchInputRef.current?.focus();
              }}
              aria-label="Clear library search"
            >
              <X size={15} aria-hidden="true" />
            </button>
          )}
        </div>
      )}

      <div className="library-filter-pills" role="group" aria-label="Filter library">
        {FILTER_OPTIONS.map((option) => (
          <button
            key={option.id}
            type="button"
            aria-pressed={filter === option.id}
            className={`library-filter-pill${filter === option.id ? ' is-active' : ''}`}
            onClick={() => setFilter(option.id)}
          >
            {option.label}
          </button>
        ))}
      </div>

      <div className="library-controls-row">
        <button
          type="button"
          className="library-sort-btn"
          onClick={handleCycleSort}
          aria-label={`Sort playlists: ${activeSort.label}`}
        >
          <ArrowUpDown size={15} aria-hidden="true" />
          <span>{activeSort.label}</span>
        </button>

        <div className="library-view-toggle" role="group" aria-label="Library layout">
          <button
            type="button"
            className={`library-view-toggle-btn${viewMode === 'grid' ? ' is-active' : ''}`}
            aria-pressed={viewMode === 'grid'}
            aria-label="Grid view"
            onClick={() => setViewMode('grid')}
          >
            <LayoutGrid size={17} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={`library-view-toggle-btn${viewMode === 'list' ? ' is-active' : ''}`}
            aria-pressed={viewMode === 'list'}
            aria-label="List view"
            onClick={() => setViewMode('list')}
          >
            <List size={17} aria-hidden="true" />
          </button>
        </div>
      </div>

      {showLikedCard && (
        <button
          type="button"
          className="card-hover glass library-pinned-card"
          onClick={() => onOpenPlaylist?.(likedTarget)}
        >
          <span className="library-pinned-icon" aria-hidden="true">
            <Heart size={22} fill="currentColor" />
          </span>
          <span className="library-pinned-text">
            <span className="library-pinned-title">Liked Songs</span>
            <span className="library-pinned-meta">
              Pinned &middot; {likedCount} {likedCount === 1 ? 'song' : 'songs'}
            </span>
          </span>
        </button>
      )}

      {visiblePlaylists.length > 0 ? (
        viewMode === 'grid' ? (
          <div className="card-grid">
            {visiblePlaylists.map((pl) => (
              <div key={pl.id} className="card-hover glass playlist-card" onClick={() => onOpenPlaylist?.(pl)}>
                <img src={playlistCover(pl) || undefined} alt="" className="playlist-card-cover" />
                <h3 className="playlist-card-title">{pl.name}</h3>
                <p className="playlist-card-description">{pl.description}</p>
              </div>
            ))}
          </div>
        ) : (
          <div className="library-list">
            {visiblePlaylists.map((pl) => {
              const cover = playlistCover(pl);
              const songCount = Array.isArray(pl.songs) ? pl.songs.length : 0;
              const subtitle = pl.description || `${songCount} ${songCount === 1 ? 'song' : 'songs'}`;
              return (
                <button
                  key={pl.id}
                  type="button"
                  className="card-hover glass library-list-row"
                  onClick={() => onOpenPlaylist?.(pl)}
                >
                  {cover ? (
                    <img src={cover} alt="" className="library-list-cover" />
                  ) : (
                    <span className="library-list-cover library-list-cover-placeholder" aria-hidden="true">
                      <Music size={20} />
                    </span>
                  )}
                  <span className="library-list-text">
                    <span className="library-list-title">{pl.name}</span>
                    <span className="library-list-description">{subtitle}</span>
                  </span>
                </button>
              );
            })}
          </div>
        )
      ) : !showLikedCard ? (
        <div className="app-empty-state">
          <Music size={38} aria-hidden="true" />
          <p>
            {hasActiveFilterOrSearch
              ? 'No playlists match this filter.'
              : 'Your library is empty. Create a playlist or import links to get started.'}
          </p>
          {hasActiveFilterOrSearch ? (
            <button type="button" className="btn-glass" onClick={handleResetFilters}>
              Reset filters
            </button>
          ) : (
            <button type="button" className="btn-glass" onClick={onImportLinks}>
              Import links
            </button>
          )}
        </div>
      ) : null}
    </div>
  );
}
