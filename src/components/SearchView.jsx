import React from 'react';
import { Loader2, Search } from 'lucide-react';
import SongRow from './SongRow';
import { SEARCH_FAILURE_MESSAGES } from '../services/ipcBridge';
import { isSameTrack } from '../services/trackIdentity';

const failureText = (reason) => SEARCH_FAILURE_MESSAGES[reason] || 'The search failed. Try again.';

// Owns only the presentation of search results. The query, the request and the
// playlists all arrive from App, which also owns persisting the library.
export default function SearchView({
  query,
  status,
  error,
  errorDetail,
  results,
  currentTrack,
  onPlay,
  likedIds,
  offlineIds,
  downloadStates = null,
  onToggleLiked,
  onMenu,
  history,
  onPickHistory,
  onClearHistory,
  onRetry,
  onHint,
  onCancelHint
}) {
  const isLoading = status === 'loading';
  const hasResults = status === 'done' && results.length > 0;

  return (
    <div className="app-view-body">
      <h1 className="app-view-title">Search</h1>

      {!hasResults && (
        <div className="search-hint">
          {isLoading ? (
            <>
              <Loader2 size={20} className="search-spinner" />
              <span>Searching for &ldquo;{query}&rdquo;...</span>
            </>
           ) : status === 'error' ? (
             <div className="search-failure">
               <span className="search-error">{failureText(error)}</span>
               {errorDetail && (
                 // yt-dlp's own words. Without this a failure cannot be
                 // diagnosed from the UI at all.
                 <code className="search-detail">{errorDetail}</code>
               )}
               <button className="btn-glass" onClick={onRetry} style={{ marginTop: '12px' }}>Try again</button>
             </div>
          ) : status === 'done' ? (
            <span>No results for &ldquo;{query}&rdquo;.</span>
          ) : history.length > 0 ? (
            /* Idle with something to go back to. Every other state keeps its own
               message: someone who just searched and got nothing needs to see
               that, not a list of older queries. */
            <div className="search-history">
              <div className="search-history-head">
                <span className="search-history-title">Recent searches</span>
                <button
                  className="search-history-clear"
                  onClick={onClearHistory}
                  title="Clear search history"
                >
                  Clear all
                </button>
              </div>
              <div className="search-history-list">
                {history.map((entry) => (
                  // A real button, so Enter and Space work without any code.
                  <button
                    key={entry}
                    className="search-history-item"
                    onClick={() => onPickHistory(entry)}
                    title={entry}
                  >
                    <Search size={14} />
                    <span>{entry}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <>
              <Search size={20} />
              <span>Type a song title or artist above and press Enter.</span>
            </>
          )}
        </div>
      )}

      {hasResults && (
        <>
          <p className="search-summary">{results.length} result{results.length === 1 ? '' : 's'} for &ldquo;{query}&rdquo;</p>
          <div className="song-list">
            {results.map((track, index) => (
              <SongRow
                key={track.id}
                track={track}
                index={index}
                isActive={isSameTrack(track, currentTrack)}
                isLiked={likedIds.has(track.id)}
                isOffline={offlineIds.has(track.id)}
                downloadPercent={downloadStates?.[track.id]?.percent ?? null}
                downloadStatus={downloadStates?.[track.id]?.status ?? null}
                onToggleLiked={onToggleLiked}
                onMenu={onMenu}
                onSelect={onPlay}
                onHint={onHint}
                onCancelHint={onCancelHint}
              />
            ))}
          </div>
        </>
      )}
    </div>
  );
}