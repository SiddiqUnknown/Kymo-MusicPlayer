import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, Coffee, Download, Link2, ListPlus, Loader2, Music, Play, Plus, PlusSquare, RefreshCw, Search, Trash2, X } from 'lucide-react';
import Sidebar from './components/Sidebar';
import KymoLogo from './components/KymoLogo';
import ImportModal from './components/ImportModal';
import CreatePlaylistDialog from './components/CreatePlaylistDialog';
import DonateModal from './components/DonateModal';
import SongRow from './components/SongRow';
import PlayerBar from './components/PlayerBar';
import LyricsView from './components/LyricsView';
import TrackErrorToast from './components/TrackErrorToast';
import ToastHost from './components/ToastHost';
import UpdateBanner from './components/UpdateBanner';
import AmbientBackground from './components/AmbientBackground';
import SearchView from './components/SearchView';
import EditPlaylistDialog from './components/EditPlaylistDialog';
import AddToPlaylistMenu from './components/AddToPlaylistMenu';
import TrackMenu from './components/TrackMenu';
import QueuePanel from './components/QueuePanel';
import { samplePlaylists } from './services/mockData';
import {
  parsePlaylist,
  resolveFullAudio,
  getToolStatus,
  getSpotifyAuthStatus,
  connectSpotifyAccount,
  disconnectSpotifyAccount,
  searchSongs,
  openExternalUrl,
  fetchTrendingMusic,
  fetchRecommendations,
  fetchSpotifyTrack,
  loadOfflineLibrary,
  downloadOfflineTracks,
  deleteOfflineTracks,
  offlineAudioUrl,
  OFFLINE_FAILURE_MESSAGES,
  RECOMMENDATION_FAILURE_MESSAGES,
  TRACK_IMPORT_FAILURE_MESSAGES,
  TRENDING_FAILURE_MESSAGES,
  describeImportFailure
} from './services/ipcBridge';
import { loadPlaylists, savePlaylists, describeLoadFailure, describeSaveFailure } from './services/playlistStore';
import { detectSource, extractImportUrls, extractSpotifyTrackId } from './services/playlistParser.mjs';
import { playlistShareFingerprint, shareKymoPlaylist } from './services/kymoShare';
import { audioPlayer } from './services/audioPlayer';
import { sanitizeTrackForStorage } from './services/streamUrl';
import { backfillCovers, dropPlaylistCoverArt, downsizeCoverUrl, lookupArtwork, youtubeThumbnail, youtubeWatchUrl } from './services/coverLookup';

import { isSameTrack } from './services/trackIdentity';
import {
  LIKED_SONGS_ID,
  addSongToPlaylist,
  addSongsToPlaylist,
  createPlaylist,
  findPlaylistBySourceUrl,
  isSongInPlaylist,
  playlistCover,
  refreshImportedPlaylist,
  removeSongFromPlaylist,
  updatePlaylist
} from './services/library';
import { showToast } from './services/toastService';
import { clearSearchHistory, readSearchHistory, rememberSearch } from './services/searchHistory';
import { artistKey, clearListenHistory, loadListenHistory, recordPlay, recordStarted, topArtists } from './services/listenHistory';

import { useAddToPlaylistMenu } from './hooks/useAddToPlaylistMenu';
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts';
import { useMediaSession } from './hooks/useMediaSession';

const MUSIC_PLACEHOLDER =
  "data:image/svg+xml;charset=utf-8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' fill='%231b1b22'/%3E%3Ctext x='32' y='43' font-size='30' text-anchor='middle' fill='%236f6f7a'%3E%F0%9F%8E%B5%3C/text%3E%3C/svg%3E";

// Playback this long counts as a listen. Short enough that a listen is not
// reported long after the fact, long enough that skipping a track in passing
// leaves no mark. See the audioPlayer subscription in this component.
const LISTEN_THRESHOLD_SECONDS = 30;

// How many placeholder cards the home feed shows while "For You" is being built.
// Matched to RECOMMENDATION_LIMIT in electron/recommendationService.js: the grid
// then fills exactly as many rows as the real feed will, so nothing shifts when
// the cards replace the skeletons.
const HOME_SKELETON_CARDS = 12;

// How many artists may seed "For You". The main process drops the ones that are
// channels rather than artists, and fills whatever is left of its budget with
// similar artists it looks up itself.
const SEED_ARTIST_COUNT = 5;

async function copyTextToClipboard(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fall back to execCommand when clipboard API is blocked in WebView.
    }
  }
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.style.position = 'fixed';
  field.style.opacity = '0';
  document.body.appendChild(field);
  field.select();
  const copied = document.execCommand('copy');
  field.remove();
  if (!copied) {
    throw new Error('copy-failed');
  }
}

export default function App() {

  // Restored synchronously from localStorage when available so the play bar
  // renders the last played track immediately on launch (in paused state).
  const [currentTrack, setCurrentTrack] = useState(() => audioPlayer.currentTrack);
  // Lightweight cold-launch logo reveal splash ('waiting' -> 'active' -> 'fading' -> 'done').
  // Skipped immediately when the user prefers reduced motion.
  const [introPhase, setIntroPhase] = useState(() => {
    if (
      typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      return 'done';
    }
    return 'waiting';
  });
  const introBlocking = introPhase === 'waiting' || introPhase === 'active';

  // Navigation & View state
  const [currentView, setCurrentView] = useState('home'); // 'home', 'search', 'library', 'playlist'
  const [mobileHomeFilter, setMobileHomeFilter] = useState('all'); // 'all' | 'recent' | 'playlists' | 'foryou'
  const [selectedPlaylist, setSelectedPlaylist] = useState(null);
  // Starts empty so a restored library never appears behind the built-in one.
  // Every add/edit/delete runs through setPlaylists, so persisting on change is
  // enough to cover the whole lifecycle.
  const [playlists, setPlaylists] = useState([]);
  const [playlistsStatus, setPlaylistsStatus] = useState('loading'); // 'loading' | 'loaded' | 'empty'
  const [storageError, setStorageError] = useState(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState([]);
  // 'idle' | 'loading' | 'done' | 'error'
  const [searchStatus, setSearchStatus] = useState('idle');
  const [searchError, setSearchError] = useState(null);
  // yt-dlp's own stderr/exit reason, kept separate from the friendly message so
  // a failure can actually be diagnosed.
  const [searchErrorDetail, setSearchErrorDetail] = useState(null);
  // Recent queries, newest first. Seeded from storage in the initializer so the
  // list is already there on the first paint instead of flashing empty.
  const [searchHistory, setSearchHistory] = useState(readSearchHistory);
  const [showLyrics, setShowLyrics] = useState(false);
  const [showQueue, setShowQueue] = useState(false);
  // Ids of the tracks with a copy on disk, for the download badge. The player
  // needs the same set as URLs, which is why it is kept as one source of truth
  // and handed over below rather than resolved twice.
  const [offlineTracks, setOfflineTracks] = useState([]);
  // { done, total, percent, title } while a download runs, null when idle.
  const [offlineProgress, setOfflineProgress] = useState(null);
  const offlineProgressRef = useRef(null);

// Trending music on the home view. 'loading' | 'done' | 'error'
  const [trendingTracks, setTrendingTracks] = useState([]);
  const [trendingStatus, setTrendingStatus] = useState('loading');
  const [trendingError, setTrendingError] = useState(null);
  // Personal recommendations for the same slot. Separate from trending because
  // they are built from different signals and can fail independently: falling
  // back must not lose the trending list or vice versa.
  const [recommendedTracks, setRecommendedTracks] = useState([]);
  const [recommendationStatus, setRecommendationStatus] = useState('idle'); // 'idle'|'loading'|'done'|'error'
  const [recommendationError, setRecommendationError] = useState(null);
  const [listenedTracks, setListenedTracks] = useState([]);
  // Every track that was ever started, whatever its length. The listen list
  // only counts what was played for a while; this one is the memory of "this
  // has been heard", which is what the home grid shows and what keeps the
  // feed from offering the same song back.
  const [playedEntries, setPlayedEntries] = useState([]);
  // Whether the history file has been read yet. 'idle' used to mean both "there
  // is nothing to personalise from" and "the file has not arrived yet", and the
  // home section swapped its heading because the two were the same state.
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [toolStatus, setToolStatus] = useState({
    ytDlpInstalled: false,
    ytDlpLabel: null,
    spotifyTokenConfigured: false,
    spotifyConnected: false,
    canConnectSpotify: false,
    loaded: false
  });
  const [connectingSpotify, setConnectingSpotify] = useState(false);
  const [resyncingPlaylistId, setResyncingPlaylistId] = useState(null);
  const [sharingPlaylistId, setSharingPlaylistId] = useState(null);

  // Search field, so the clear button can hand the caret back to it
  const searchInputRef = useRef(null);
  // Last query that actually ran, so instant search does not re-run it.
  const lastSearchedRef = useRef('');
  const searchRequestRef = useRef(0);
  
  // Carousel refs for smooth scrolling
  const playlistCarouselRef = useRef(null);
  const trendingCarouselRef = useRef(null);

  // Modal Import Playlist state
  const [showImportModal, setShowImportModal] = useState(false);
  // Modal Create Playlist state
  const [showCreatePlaylist, setShowCreatePlaylist] = useState(false);
  // Modal Donate state
  const [showDonateModal, setShowDonateModal] = useState(false);
  // Modal Edit Playlist state, holding the playlist being edited
  const [playlistBeingEdited, setPlaylistBeingEdited] = useState(null);
  const [importUrl, setImportUrl] = useState('');
  const [importTargetMode, setImportTargetMode] = useState('new');
  const [importTargetPlaylistId, setImportTargetPlaylistId] = useState('');
  const [importPlaylistName, setImportPlaylistName] = useState('');
  const [importing, setImporting] = useState(false);
  const [importProgress, setImportProgress] = useState(0);
  const [importStatusText, setImportStatusText] = useState('');
  const [importError, setImportError] = useState('');

  // Add-to-playlist menu, shared by the search results and the open playlist.
  const addMenu = useAddToPlaylistMenu(selectedPlaylist?.id);
  // The row "..." menu. Reset with the list it points at: a menu left open
  // across a search or a playlist change points at rows that are gone.
  const rowMenu = useAddToPlaylistMenu(`${currentView}|${selectedPlaylist?.id || ''}|${searchQuery}`);
  // Shortcuts stay out of the way while a modal owns the keyboard.
  useKeyboardShortcuts({ enabled: !showImportModal && !showCreatePlaylist && !showDonateModal && !playlistBeingEdited && !showQueue, searchInputRef });
  // OS media controls and the window title follow the playing track.
useMediaSession(currentTrack);

  useEffect(() => {
    if (
      typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      return undefined;
    }
    let raf1 = 0;
    let raf2 = 0;
    let fadeTimer = null;
    let doneTimer = null;

    const startReveal = () => {
      setIntroPhase('active');
      fadeTimer = setTimeout(() => setIntroPhase('fading'), 650);
      doneTimer = setTimeout(() => setIntroPhase('done'), 890);
    };

    if (typeof requestAnimationFrame === 'function') {
      raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(startReveal);
      });
    } else {
      startReveal();
    }

    return () => {
      if (raf1 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf1);
      if (raf2 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf2);
      if (fadeTimer) clearTimeout(fadeTimer);
      if (doneTimer) clearTimeout(doneTimer);
    };
  }, []);

  // Records what was actually listened to, which is the only thing the "For You"
  // feed has to work from.
  //
  // A listen is counted after LISTEN_THRESHOLD_SECONDS of playback rather than on
  // `ended`, because a skip three seconds in is not a listen and waiting for a
  // full song to finish means the count lags reality by minutes. Once per load:
  // the guard resets on every trackchange, so `repeat: one` replaying the same
  // file forever cannot inflate the count. Preview-only tracks are skipped -
  // a 30-second Spotify stub is not a listen, and the offline work already
  // established where that boundary sits.
  //
  // Short tracks still count: timeupdate fires at 4Hz, so anything at or under
  // the threshold is recorded on its first tick.
  useEffect(() => {
    let countedFor = null;
    let startedFor = null;

    return audioPlayer.subscribe((event, payload) => {
      if (event === 'trackchange' || event === 'resolving') {
        countedFor = null;
        if (event !== 'trackchange') return;
        // A track that was started has been heard, however briefly it was
        // left running. That is what the home grid shows and what the feed
        // must not offer back, so it is recorded whatever the listen count
        // does with it.
        const started = payload?.track || payload || audioPlayer.currentTrack;
        if (!started || !started.id || started.id === startedFor) return;
        startedFor = started.id;
        recordStarted(started).then((next) => {
          setPlayedEntries(next);
        });
        return;
      }
      if (event !== 'timeupdate' && event !== 'play') return;
      if (countedFor !== null) return;

      const track = audioPlayer.currentTrack;
      if (!track || track.previewOnly === true) return;
      // An empty id would make every listen of the same song collapse into one.
      if (!track.id) return;

      const played = audioPlayer.getCurrentTime();
      if (played < LISTEN_THRESHOLD_SECONDS) return;

      countedFor = track.id;
      // recordPlay writes the file, so it resolves a tick later. The guard above
      // already stopped a second call, and the returned list is authoritative,
      // so there is nothing to merge with the state this closure captured.
      recordPlay({ ...track, id: track.id, at: Date.now() }).then((next) => {
        setListenedTracks(next);
      });
    });
  }, []);

  // The history now lives in a file owned by the main process, so it cannot be
  // read synchronously during the first render. Loaded on launch; while it is in
  // flight the recommendation seeds are simply empty, and the "For You" effect
  // below refires on its own as soon as the seeds change.
  useEffect(() => {
    let cancelled = false;
    loadListenHistory().then((history) => {
      if (cancelled) return;
      setListenedTracks(Array.isArray(history?.plays) ? history.plays : []);
      setPlayedEntries(Array.isArray(history?.played) ? history.played : []);
      setHistoryLoaded(true);
    });
    return () => { cancelled = true; };
  }, []);

  // Player wiring. The queue is intentionally left empty: audio only starts
  // when the user chooses a track. Resolving a stream can take seconds, so it
  // happens inside audioPlayer (with next-track prefetch), not in a render.
  useEffect(() => {
    const unsubscribe = audioPlayer.subscribe((event, payload) => {
      if (event === 'restore') {
        setCurrentTrack(payload?.currentTrack ?? audioPlayer.currentTrack ?? null);
        return;
      }
      if (event !== 'trackchange' && event !== 'resolving') return;
      // `trackchange` hands over the track itself; `resolving` wraps it. Reading
      // `payload.track` for both misses every `trackchange`, so any song that
      // loads without a stream lookup - a cached URL, a preview, the next track
      // on auto-advance - left this view (and the lyrics it feeds) on the
      // previous song while the player bar had already moved on.
      const track = payload?.track || payload;
      if (track) {
        setCurrentTrack(track);
        // Close lyrics view when track changes, so playlist remains accessible
        setShowLyrics(false);
      }
    });

    audioPlayer.setStreamResolver(resolveFullAudio);
    audioPlayer.hydratePersistedState();

    return () => {
      unsubscribe();
      audioPlayer.setStreamResolver(null);
    };
  }, []);

  // Downloads made while the app is running must reach the player too, so the
  // copy handed over is derived from the state rather than read once.
  useEffect(() => {
    audioPlayer.setOfflineTracks(
      offlineTracks.map((entry) => ({ id: entry.id, url: offlineAudioUrl(entry.id) }))
    );
  }, [offlineTracks]);

  // When a track is resolved, backfill its duration into any playlist that
  // holds it with a missing/zero duration. This repairs records that were saved
  // before the resolver knew the length (e.g. history-only plays).
  useEffect(() => {
    const unsubscribe = audioPlayer.subscribe((event, payload) => {
      if (event !== 'resolved') return;
      const track = payload?.track;
      if (!track || !track.id || !track.resolvedDuration || track.resolvedDuration <= 0) return;
      setPlaylists((prev) => {
        let anyChanged = false;
        const next = prev.map((pl) => {
          let playlistChanged = false;
          const songs = (pl.songs || []).map((s) => {
            if (s.id !== track.id) return s;
            const current = Number(s.duration);
            if (Number.isFinite(current) && current > 0) return s;
            playlistChanged = true;
            anyChanged = true;
            return { ...s, duration: track.resolvedDuration };
          });
          return playlistChanged ? { ...pl, songs } : pl;
        });
        return anyChanged ? next : prev;
      });
    });
    return () => unsubscribe();
  }, []);

  // The offline library is read once on launch, and the download badge is
  // driven from it, so the two can never disagree about what is on disk.
  useEffect(() => {
    let cancelled = false;
    loadOfflineLibrary().then((result) => {
      if (cancelled) return;
      if (result.success) {
        setOfflineTracks(result.tracks);
        return;
      }
      // preload.js is read on every window load but main.js only when the
      // process starts, so reloading the renderer leaves the window able to
      // call channels the running main process never registered. Nothing about
      // offline mode works in that state and every failure message would be a
      // dead end, so it is named once here instead.
      if (result.reason === 'bridge-stale') {
        showToast(OFFLINE_FAILURE_MESSAGES['bridge-stale']);
      }
    });
    return () => { cancelled = true; };
  }, []);

  // Progress is pushed per track for the length of a download. The ref keeps the
  // listener stable so it does not resubscribe on every reading.
  useEffect(() => {
    const listen = window.siddtifyApi?.offline?.onProgress;
    if (typeof listen !== 'function') return undefined;
    return listen((progress) => {
      offlineProgressRef.current = progress;
      setOfflineProgress(progress);
    });
  }, []);


  // External tool availability (yt-dlp, Spotify token) — deferred until the
  // cold-launch splash finishes so Android WebView holds a steady 60fps.
  const toolStatusFetchedRef = useRef(false);
  useEffect(() => {
    if (introBlocking || toolStatusFetchedRef.current) return undefined;
    let cancelled = false;
    Promise.all([getToolStatus(), getSpotifyAuthStatus()]).then(([status, spotifyAuth]) => {
      if (cancelled) return;
      toolStatusFetchedRef.current = true;
      if (!status?.success) {
        setToolStatus(prev => ({
          ...prev,
          spotifyConnected: Boolean(spotifyAuth?.connected),
          canConnectSpotify: Boolean(spotifyAuth?.supported),
          loaded: true
        }));
        return;
      }
      setToolStatus({
        ytDlpInstalled: Boolean(status.data?.ytDlp?.installed),
        ytDlpLabel: status.data?.ytDlp?.label || null,
        spotifyTokenConfigured: Boolean(status.data?.spotifyTokenConfigured),
        spotifyConnected: Boolean(status.data?.spotifyConnected || spotifyAuth?.connected),
        canConnectSpotify: Boolean(spotifyAuth?.supported),
        loaded: true
      });
    }).catch(() => {
      if (!cancelled) {
        toolStatusFetchedRef.current = true;
        setToolStatus(prev => ({ ...prev, loaded: true }));
      }
    });
    return () => { cancelled = true; };
  }, [introBlocking]);

  const loadedPlaylistsRef = useRef(null);
  const coverPassDoneRef = useRef(false);

  // Restore the saved library on launch so imported playlists are already in
  // the sidebar and library without being imported again.
  useEffect(() => {
    let cancelled = false;

    loadPlaylists().then(result => {
      if (cancelled) return;

      if (result.status === 'loaded') {
        // Clear stale previewOnly flags and unknown-total tracksTruncated flags
        // saved by earlier Spotify embed imports.
        const cleaned = result.playlists.map(pl => ({
          ...pl,
          ...(pl?.tracksTruncated && !pl?.trackTotal
            ? { tracksTruncated: false, sourceTrackLimit: null }
            : {}),
          songs: Array.isArray(pl.songs)
            ? pl.songs.map(s => (s?.requiresFullAudio && s?.previewOnly ? { ...s, previewOnly: false } : s))
            : []
        }));
        // May legitimately be empty: the user deleted every playlist.
        loadedPlaylistsRef.current = cleaned;
        setPlaylists(cleaned);
        setPlaylistsStatus('loaded');
        return;
      }

      setPlaylists(samplePlaylists);
      setPlaylistsStatus('empty');
      const failure = describeLoadFailure(result);
      if (failure) setStorageError(failure);
    });

    return () => { cancelled = true; };
  }, []);

  // Persist after every change to the library. The first settled run is skipped
  // because it only mirrors what was just read back.
  const skipPersist = useRef(true);
  useEffect(() => {
    if (playlistsStatus === 'loading') return;
    if (skipPersist.current) {
      skipPersist.current = false;
      return;
    }

    let cancelled = false;
    savePlaylists(playlists).then(result => {
      if (cancelled) return;
      setStorageError(result.ok ? null : describeSaveFailure(result));
    });

    return () => { cancelled = true; };
  }, [playlists, playlistsStatus]);

  // Handlers

  // Dynamic greeting based on time
  const getGreeting = useCallback(() => {
    const hour = new Date().getHours();
    if (hour >= 5 && hour < 12) return 'Good Morning';
    if (hour >= 12 && hour < 17) return 'Good Afternoon';
    if (hour >= 17 && hour < 22) return 'Good Evening';
    return 'Good Night';
  }, []);

  // Carousel scroll handlers
  const handleCarouselScroll = useCallback((carouselRef, direction) => {
    if (!carouselRef.current) return;
    const { clientWidth } = carouselRef.current;
    const scrollAmount = clientWidth * 0.75;
    carouselRef.current.scrollBy({
      left: direction === 'left' ? -scrollAmount : scrollAmount,
      behavior: 'smooth'
    });
  }, []);

  // Artwork pass over a whole library: first drop covers that are really the
  // playlist's own image, then fill whatever art is still missing. A playlist
// with nothing to change comes back as the same object, so the caller only
  // persists when something was stripped or filled.
  const fillMissingCovers = useCallback(async (list) => {
    let filled = 0;
    let stripped = 0;
    let downsized = 0;
    const next = [];
    for (const entry of list) {
      const cleaned = dropPlaylistCoverArt(entry);
      const strippedHere = cleaned.stripped;
      stripped += strippedHere;
      const result = await backfillCovers(cleaned.playlist.songs || []);
      filled += result.filled;

      // Covers stored before the app asked for thumbnails the size it draws are
      // brought down here, on the same pass and under the same "only persist if
      // something changed" rule. Without it every existing row keeps requesting
      // the oversized artwork forever.
      let downsizedHere = 0;
      const songs = (result.filled ? result.tracks : cleaned.playlist.songs || []).map((song) => {
        const cover = downsizeCoverUrl(song?.cover);
        if (!cover || cover === song.cover) return song;
        downsizedHere += 1;
        return { ...song, cover };
      });
      downsized += downsizedHere;

      const changed = strippedHere || result.filled || downsizedHere > 0;
      next.push(changed ? { ...cleaned.playlist, songs } : entry);
    }
    return { playlists: next, filled, stripped, downsized };
  }, []);

  // Run the one-time legacy cover cleanup/backfill pass after the intro splash
  // finishes so startup animation stays completely free of network/CPU work.
  useEffect(() => {
    if (introBlocking || playlistsStatus !== 'loaded' || coverPassDoneRef.current) return undefined;
    const cleaned = loadedPlaylistsRef.current;
    if (!cleaned) return undefined;

    let cancelled = false;
    fillMissingCovers(cleaned).then(({ playlists: next, filled, stripped, downsized }) => {
      if (cancelled) return;
      coverPassDoneRef.current = true;
      if (filled > 0 || stripped > 0 || downsized > 0) {
        setPlaylists((current) => (current === cleaned ? next : current));
      }
    });
    return () => { cancelled = true; };
  }, [fillMissingCovers, introBlocking, playlistsStatus]);

  // Single owner of library writes. `selectedPlaylist` is a stored object rather
  // than a view derived from `playlists`, so any write that touches it has to
  // refresh the snapshot as well - otherwise an edit made while that playlist
  // is on screen leaves its header and rows stale. Centralising it here is what
  // keeps add, unlike, remove and rename from drifting apart.
  const commitLibraryChange = useCallback((next, changedId) => {
    setPlaylists(next);
    setSelectedPlaylist((previous) => {
      if (previous?.id !== changedId) return previous;
      return next.find((entry) => entry.id === changedId) || previous;
    });
  }, []);

  const handleDeletePlaylist = useCallback((id) => {
    const playlist = playlists.find(pl => pl.id === id);
    if (!playlist || !window.confirm(`Delete "${playlist.name}"? This cannot be undone.`)) return;
    setPlaylists(prev => prev.filter(pl => pl.id !== id));
    if (selectedPlaylist?.id === id) {
      setSelectedPlaylist(null);
      setCurrentView('library');
    }
    showToast(`Deleted ${playlist.name}`);
  }, [playlists, selectedPlaylist]);

  const handleClearPlaylistSongs = useCallback((id) => {
    const playlist = playlists.find(pl => pl.id === id);
    if (!playlist || !window.confirm(`Remove all songs from "${playlist.name}"?`)) return;
    commitLibraryChange(
      playlists.map(pl => (pl.id === id ? { ...pl, songs: [] } : pl)),
      id
    );
    showToast(`Cleared ${playlist.name}`);
  }, [commitLibraryChange, playlists]);

  const handleDeleteSong = useCallback((playlistId, song) => {
    commitLibraryChange(playlists.map(pl => (
      pl.id === playlistId
        ? { ...pl, songs: (pl.songs || []).filter(s => s.id !== song.id) }
        : pl
    )), playlistId);
  }, [commitLibraryChange, playlists]);

  // In-app navigation stack for Android hardware/gesture Back navigation.
  const viewHistoryRef = useRef([]);
  const navStateRef = useRef({ view: 'home', playlistId: null });
  navStateRef.current = { view: currentView, playlistId: selectedPlaylist?.id || null };

  const pushNavHistory = useCallback(() => {
    const prev = navStateRef.current;
    const stack = viewHistoryRef.current;
    const top = stack[stack.length - 1];
    if (!top || top.view !== prev.view || top.playlistId !== prev.playlistId) {
      stack.push(prev);
      if (stack.length > 20) stack.shift();
    }
  }, []);

  const openPlaylist = useCallback((playlist) => {
    if (navStateRef.current.view !== 'playlist' || navStateRef.current.playlistId !== playlist?.id) {
      pushNavHistory();
    }
    setSelectedPlaylist(playlist);
    setCurrentView('playlist');
    setShowLyrics(false);
  }, [pushNavHistory]);

  const goToView = useCallback((view) => {
    if (navStateRef.current.view !== view) {
      if (view === 'home') {
        viewHistoryRef.current = [];
      } else {
        pushNavHistory();
      }
    }
    setCurrentView(view);
    if (view !== 'playlist') setSelectedPlaylist(null);
    setShowLyrics(false);
  }, [pushNavHistory]);

  const handleNavigate = useCallback((view, playlist = null) => {
    if (view === 'playlist' && playlist) {
      openPlaylist(playlist);
      return;
    }
    goToView(view);
  }, [goToView, openPlaylist]);

  // Ref holding the latest state for Android's synchronous OnBackPressedDispatcher
  // bridge (`window.__siddtifyHandleBack`) without re-registering on every render.
  const backContextRef = useRef(null);
  backContextRef.current = {
    rowMenu,
    addMenu,
    showImportModal,
    showCreatePlaylist,
    showDonateModal,
    playlistBeingEdited,
    showQueue,
    showLyrics,
    currentView,
    mobileHomeFilter,
    playlists
  };

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;

    const handleAndroidBack = () => {
      const ctx = backContextRef.current;
      if (!ctx) return false;

      if (ctx.rowMenu.menu) {
        ctx.rowMenu.closeMenu();
        return true;
      }
      if (ctx.addMenu.menu) {
        ctx.addMenu.closeMenu();
        return true;
      }
      if (ctx.showImportModal) {
        setShowImportModal(false);
        return true;
      }
      if (ctx.showCreatePlaylist) {
        setShowCreatePlaylist(false);
        return true;
      }
      if (ctx.showDonateModal) {
        setShowDonateModal(false);
        return true;
      }
      if (ctx.playlistBeingEdited) {
        setPlaylistBeingEdited(null);
        return true;
      }
      if (typeof window.__siddtifyCloseNowPlaying === 'function') {
        window.__siddtifyCloseNowPlaying();
        return true;
      }
      if (ctx.showQueue) {
        setShowQueue(false);
        return true;
      }
      if (ctx.showLyrics) {
        setShowLyrics(false);
        return true;
      }

      if (ctx.currentView !== 'home') {
        const prev = viewHistoryRef.current.pop();
        if (prev?.view === 'playlist' && prev.playlistId) {
          const found = ctx.playlists.find((pl) => pl.id === prev.playlistId);
          if (found) {
            setSelectedPlaylist(found);
            setCurrentView('playlist');
            return true;
          }
        }
        const fallbackView = prev?.view && prev.view !== 'playlist'
          ? prev.view
          : (ctx.currentView === 'playlist' ? 'library' : 'home');
        setSelectedPlaylist(null);
        setCurrentView(fallbackView);
        return true;
      }

      if (ctx.mobileHomeFilter !== 'all') {
        setMobileHomeFilter('all');
        return true;
      }

      return false;
    };

    window.__siddtifyHandleBack = handleAndroidBack;
    return () => {
      if (window.__siddtifyHandleBack === handleAndroidBack) {
        delete window.__siddtifyHandleBack;
      }
    };
  }, []);

  const openImportModalForPlaylist = useCallback((playlistId = null) => {
    // Wait for the store to settle: an import that lands first would otherwise
    // be overwritten by the library read.
    if (playlistsStatus === 'loading') return;
    if (playlistId) {
      setImportTargetMode('existing');
      setImportTargetPlaylistId(playlistId);
    } else {
      setImportTargetMode('new');
      setImportTargetPlaylistId(playlists[0]?.id || '');
    }
    setImportPlaylistName('');
    setShowImportModal(true);
  }, [playlists, playlistsStatus]);

  const handleShowImportModal = useCallback(() => {
    openImportModalForPlaylist(null);
  }, [openImportModalForPlaylist]);

  // Creating is also a library write, so it waits for the same reason.
  const handleOpenCreatePlaylist = useCallback(() => {
    if (playlistsStatus === 'loading') return;
    setShowCreatePlaylist(true);
  }, [playlistsStatus]);

  const handleCloseCreatePlaylist = useCallback(() => setShowCreatePlaylist(false), []);

  // Returns the failure reason so the dialog can keep itself open and explain.
  const handleCreatePlaylist = useCallback((name) => {
    if (playlistsStatus === 'loading') return { error: 'library-loading' };
    const { playlist, error } = createPlaylist(name, playlists);
    if (error || !playlist) return { error };

    setPlaylists((previous) => [...previous, playlist]);
    setShowCreatePlaylist(false);
    showToast(`Created ${playlist.name}`);
    return { error: null };
  }, [playlists, playlistsStatus]);

  const handleToggleLyrics = useCallback(() => {
    // Lyrics belong to a track; there is nothing to show before one is picked.
    if (!currentTrack) return;
    setShowLyrics(previous => !previous);
  }, [currentTrack]);
  const handleCloseLyrics = useCallback(() => setShowLyrics(false), []);
  const handleToggleQueue = useCallback(() => setShowQueue(prev => !prev), []);
  const handleCloseQueue = useCallback(() => setShowQueue(false), []);
  const handleDismissStorageError = useCallback(() => setStorageError(null), []);

  const playlistSongs = Array.isArray(selectedPlaylist?.songs) && selectedPlaylist.songs.length > 0
    ? selectedPlaylist.songs
    : null;
  // Memoized so the row list and the callbacks it depends on keep a stable
  // identity across renders.
  const playableSongs = useMemo(
    () => playlistSongs?.filter(song => Boolean(song?.audioUrl) || song?.requiresFullAudio === true || offlineIds.has(song?.id)) ?? [],
    [playlistSongs, offlineIds]
  );
  // Liked Songs has its own entry at the top of the add menu, so it is not
  // repeated in the playlist list underneath it.
  const customPlaylists = useMemo(
    () => playlists.filter(playlist => playlist.id !== LIKED_SONGS_ID),
    [playlists]
  );
  const offlineIds = useMemo(() => new Set(offlineTracks.map(entry => entry.id)), [offlineTracks]);

  // The played tracks, rebuilt into full tracks.
  //
  // The history file stores an id, a title and an artist and nothing else, so
  // the cover has to be found again. A track that is in a playlist gives up the
  // whole song it was saved as - its artwork, its length and its source page -
  // because that is the same track the listener played. The title and the
  // artist stay the played ones: the library may name the song differently.
  const enrichedPlayedTracks = useMemo(() => {
    const trackMap = new Map();

    // Build a map of all tracks from all playlists
    for (const playlist of playlists) {
      if (!Array.isArray(playlist.songs)) continue;
      for (const song of playlist.songs) {
        if (song?.id && song?.cover) {
          trackMap.set(song.id, song);
        }
      }
    }

    // Enrich the played tracks with the song the library holds for them
    return playedEntries.map((play) => {
      const known = trackMap.get(play.id);
      if (!known) return play;
      return {
        ...known,
        ...play,
        title: play.title || known.title,
        artist: play.artist || known.artist
      };
    });
  }, [playedEntries, playlists]);

  // The six most recently started tracks, newest first.
  //
  // The played list is stored oldest first - an entry is appended, and nothing
  // reorders it - so taking the first six showed the oldest songs ever played
  // under a "Good Morning" heading. The grid and the queue it starts are the
  // same list, so "next track" walks the recent songs rather than the old ones.
  const recentBase = useMemo(
    () => enrichedPlayedTracks.slice(-6).reverse(),
    [enrichedPlayedTracks]
  );


  // Everything the listener has heard, by id and by title.
  //
  // The id is exact; the title catches the same song uploaded by another
  // channel, which has a different id and the channel's name where the artist
  // was.
  const playedIds = useMemo(
    () => playedEntries.map((entry) => entry.id).filter(Boolean),
    [playedEntries]
  );
  const playedKeys = useMemo(
    () => playedEntries
      .filter((entry) => entry.artist || entry.title)
      .map((entry) => `${entry.artist}|${entry.title}`),
    [playedEntries]
  );

  // The feed filtered against what has been heard, here as well as in the
  // main process: the renderer knows the history as it stands right now, so
  // a song played a moment ago leaves the list without waiting for a rebuild.
  const visibleRecommendations = useMemo(() => {
    const heard = new Set(playedIds);
    return recommendedTracks.filter((track) => !heard.has(track.id));
  }, [recommendedTracks, playedIds]);

  // Artwork for the grid, looked up where the playlists cannot help.
  //
  // A song that is not in any playlist has no cover of its own, and the grid
  // would be a column of placeholder icons. iTunes answers for artist and
  // title, one request per track, and only for the tracks actually on screen.
  // A YouTube id needs no request at all: the picture of that video is one URL
  // away, so only the ids iTunes has to recognise are looked up.
  const [artworkById, setArtworkById] = useState({});
  useEffect(() => {
    if (introBlocking) return undefined;
    const missing = recentBase.filter((track) => (
      !track.cover
      && !youtubeThumbnail(track.id)
      && !artworkById[track.id]
    ));
    if (missing.length === 0) return undefined;

    let cancelled = false;
    Promise.all(missing.map(async (track) => {
      const url = await lookupArtwork(track.artist, track.title);
      return url ? [track.id, url] : null;
    })).then((found) => {
      if (cancelled) return;
      const entries = found.filter(Boolean);
      if (entries.length === 0) return;
      setArtworkById((previous) => ({ ...previous, ...Object.fromEntries(entries) }));
    });

    return () => { cancelled = true; };
  }, [recentBase, artworkById, introBlocking]);

  // The recent tracks, with the artwork on the track itself.
  //
  // The card drew the picture from a side table, so the track it handed to the
  // player had no cover: the lyrics view showed its placeholder and the
  // ambient backdrop kept the old picture. The cover belongs to the track, and
  // the source page with it - the resolver then plays the very video the
  // picture belongs to instead of searching for the title and possibly landing
  // on a different upload.
  const recentTracks = useMemo(
    () => recentBase.map((track) => {
      const cover = track.cover || youtubeThumbnail(track.id) || artworkById[track.id];
      if (!cover) return track;
      return {
        ...track,
        cover,
        sourcePageUrl: track.sourcePageUrl || youtubeWatchUrl(track.id)
      };
    }),
    [recentBase, artworkById]
  );

/**
   * Downloads the playable songs in the open playlist that are not on disk yet.
   *
   * Songs already downloaded are filtered out here so the click does no work at
   * all when the playlist is fully offline, but the main process still checks
   * every track it is handed: this list is a snapshot taken when the library was
   * last read, and only the main process knows whether the file is still there.
   */
  const handleDownloadPlaylist = useCallback(async () => {
    if (offlineProgressRef.current || playableSongs.length === 0) return;

    const missing = playableSongs.filter(song => !offlineIds.has(song.id));
    // Reported alongside anything the main process also skipped, so the count
    // covers both halves of the check.
    const skippedOnTheWayOut = playableSongs.length - missing.length;

    if (missing.length === 0) {
      showToast(`All ${playableSongs.length} songs in this playlist are already available offline`);
      return;
    }

    const initialProgress = { done: 0, total: missing.length, percent: 0, title: null, phase: 'starting' };
    offlineProgressRef.current = initialProgress;
    setOfflineProgress(initialProgress);
    try {
      const result = await downloadOfflineTracks(
        missing.map(({ id, title, artist, sourcePageUrl }) => ({ id, title, artist, sourcePageUrl }))
      );

      if (result.ok === false && result.downloaded.length === 0 && result.failed.length === 0) {
        showToast(OFFLINE_FAILURE_MESSAGES[result.reason] || 'The download could not be started.');
        return;
      }

      // Read back from the main process rather than trusting the summary, so the
      // badge and the player agree with what is actually on disk.
      const library = await loadOfflineLibrary();
      if (library.success) setOfflineTracks(library.tracks);

      const skipped = skippedOnTheWayOut + result.alreadyHave.length;
      const parts = [];

      if (result.downloaded.length > 0) {
        const n = result.downloaded.length;
        parts.push(`Downloaded ${n} new song${n === 1 ? '' : 's'} for offline use`);
      }
      if (skipped > 0) parts.push(`skipped ${skipped} already downloaded`);
      if (result.failed.length > 0) {
        const n = result.failed.length;
        const reason = OFFLINE_FAILURE_MESSAGES[result.failed[0].reason] || result.failed[0].reason;
        parts.push(`${n} failed: ${reason}`);
      }

      showToast(parts.join('. ') || 'Everything in this playlist is already available offline');
    } finally {
      offlineProgressRef.current = null;
      setOfflineProgress(null);
    }
  }, [playableSongs, offlineIds]);

  const handleDownloadTrack = useCallback(async (track) => {
    if (!track?.id || offlineProgressRef.current) return;

    const initialProgress = { done: 0, total: 1, percent: 0, title: track.title, phase: 'starting' };
    offlineProgressRef.current = initialProgress;
    setOfflineProgress(initialProgress);
    try {
      const result = await downloadOfflineTracks([{ id: track.id, title: track.title, artist: track.artist, sourcePageUrl: track.sourcePageUrl }]);

      if (result.ok === false && result.downloaded.length === 0) {
        showToast(OFFLINE_FAILURE_MESSAGES[result.reason] || 'Download failed.');
        return;
      }

      const library = await loadOfflineLibrary();
      if (library.success) setOfflineTracks(library.tracks);

      if (result.downloaded.length > 0) {
        showToast(`Downloaded ${track.title} for offline use`);
      } else if (result.failed.length > 0) {
        const reason = OFFLINE_FAILURE_MESSAGES[result.failed[0].reason] || result.failed[0].reason;
        showToast(`Download failed: ${reason}`);
      }
    } finally {
      offlineProgressRef.current = null;
      setOfflineProgress(null);
    }
  }, [offlineIds]);

  const handleRemoveOfflineTrack = useCallback(async (track) => {
    if (!track?.id) return;

    const result = await deleteOfflineTracks([track.id]);
    if (result.ok && result.removed.length > 0) {
      const library = await loadOfflineLibrary();
      if (library.success) setOfflineTracks(library.tracks);
      showToast(`Removed ${track.title} from offline library`);
    } else if (result.failed.length > 0) {
      const reason = OFFLINE_FAILURE_MESSAGES[result.failed[0].reason] || 'Remove failed';
      showToast(reason);
    }
  }, []);

  const handleRemoveAllOffline = useCallback(async () => {
    if (offlineTracks.length === 0) return;
    if (!window.confirm(`Remove all ${offlineTracks.length} offline track(s)? This cannot be undone.`)) return;

    const ids = offlineTracks.map(t => t.id);
    const result = await deleteOfflineTracks(ids);
    
    const library = await loadOfflineLibrary();
    if (library.success) setOfflineTracks(library.tracks);

    if (result.removed.length > 0) {
      showToast(`Removed ${result.removed.length} track(s) from offline library`);
    }
  }, [offlineTracks]);


  // Single owner of "the user picked this track".
  //
  // The highlight is set synchronously, on the same render as the click, rather
  // than waiting for the player to resolve a stream. Resolution can take
  // seconds, and a track whose cached URL was reused emits no resolving event
  // at all, so waiting on the event stream made the selection look dead
  // depending on which direction the change came from. Setting it here is
  // direction-independent by construction - nothing in this path looks at the
  // row index.
  const selectTrack = useCallback((track, queue) => {
    if (!track) return;
    setCurrentTrack(track);
    audioPlayer.playSong(track, queue);
  }, []);

const handlePlayPlaylistSong = useCallback((song) => {
    selectTrack(song, playableSongs);
  }, [selectTrack, playableSongs]);

  // The pointer resting on a row is the only signal that arrives before the
  // click, and resolving is the slow part of playing a track, so the pointer is
  // the moment to start it.
  const handleHintTrack = useCallback((song, options) => {
    audioPlayer.hintTrack(song, options);
  }, []);

  const handleCancelHint = useCallback(() => {
    audioPlayer.cancelHint();
  }, []);

  // Opening a playlist warms its first track, which is the one "Play All" and
  // the top row both need. Keyed on the playlist id rather than the song list so
  // a cover backfill landing mid-view does not re-run the resolve.
  useEffect(() => {
    if (currentView !== 'playlist') return;
    const first = playableSongs[0];
    if (!first || !audioPlayer.streamResolver) return;
    audioPlayer.resolveStream(first).catch(() => {
      // A failed warm-up is not a failure the user did: the click will retry it.
    });
  }, [currentView, selectedPlaylist?.id]);

  // Play All starts at the top of the queue, so the highlight moves with it
  // through the same path as a row click.
  const handlePlayAll = useCallback(() => {
    if (playableSongs.length > 0) selectTrack(playableSongs[0], playableSongs);
  }, [selectTrack, playableSongs]);

  const closeImportModal = useCallback(() => {
    setShowImportModal(false);
    setImportUrl('');
    setImportTargetMode('new');
    setImportTargetPlaylistId('');
    setImportPlaylistName('');
    setImportProgress(0);
    setImportStatusText('');
    setImportError('');
  }, []);

  // Spotify track link -> metadata from oEmbed -> the matching YouTube upload
  // -> play it. The YouTube hit is used as the song record rather than the
  // oEmbed metadata on its own, so the player already has a videoId to hand to
  // yt-dlp: no second resolution step, and the duration is real.
  const importTrackLink = useCallback(async (url) => {
    setImporting(true);
    setImportError('');
    setImportProgress(20);
    setImportStatusText('Fetching track from Spotify...');

    const meta = await fetchSpotifyTrack(url);
    if (!meta.success) {
      setImporting(false);
      setImportProgress(0);
      setImportStatusText('');
      setImportError(TRACK_IMPORT_FAILURE_MESSAGES[meta.reason] || `Import failed (${meta.reason}).`);
      return;
    }

    setImportProgress(60);
    setImportStatusText(`Looking up "${meta.track.title}" on YouTube...`);

    // Spotify gives the title but usually no artist for a track, so the query
    // is the title alone in that case rather than "Unknown Artist <title>".
    const query = [meta.track.artist, meta.track.title].filter(Boolean).join(' ');
    const found = await searchSongs(query);
    const match = found.success ? found.results[0] : null;
    if (!match) {
      setImporting(false);
      setImportProgress(0);
      setImportStatusText('');
      setImportError(TRACK_IMPORT_FAILURE_MESSAGES['search-failed']);
      return;
    }

    // Spotify's artwork is the more recognisable one, and the YouTube upload
    // supplies what oEmbed did not: the artist and the duration.
    const song = {
      ...match,
      artist: match.artist || meta.track.artist || 'Unknown Artist',
      cover: meta.track.cover || match.cover
    };

    setImporting(false);
    setImportProgress(100);
    closeImportModal();
    showToast(`Playing ${song.title} - ${song.artist}`);
    selectTrack(song, [song]);
  }, [closeImportModal, selectTrack]);

  const handleConnectSpotify = useCallback(async () => {
    if (connectingSpotify) return;
    setConnectingSpotify(true);
    try {
      const result = await connectSpotifyAccount();
      if (result?.connected) {
        setToolStatus(prev => ({ ...prev, spotifyConnected: true }));
        showToast('Spotify account connected');
      } else if (result?.reason && result.reason !== 'cancelled' && result.reason !== 'login-already-open') {
        showToast('Could not connect Spotify account', { tone: 'error' });
      }
    } finally {
      setConnectingSpotify(false);
    }
  }, [connectingSpotify]);

  const handleDisconnectSpotify = useCallback(async () => {
    if (connectingSpotify) return;
    setConnectingSpotify(true);
    try {
      await disconnectSpotifyAccount();
      setToolStatus(prev => ({ ...prev, spotifyConnected: false }));
      showToast('Spotify account disconnected');
    } finally {
      setConnectingSpotify(false);
    }
  }, [connectingSpotify]);

  const fetchAndPreparePlaylist = useCallback(async (url, onProgress) => {
    const source = detectSource(url);
    onProgress?.(15, `Fetching ${source} playlist metadata...`);

    let result;
    try {
      result = await parsePlaylist(url);
    } catch (error) {
      console.error('[Import] Playlist fetch failed:', error);
      result = { success: false, reason: 'bridge-threw', message: error?.message };
    }

    if (!result.success) {
      return { success: false, result };
    }

    onProgress?.(80, `Parsed ${result.data.tracks.length} tracks...`);

    // Tracks with no art get artwork from iTunes, so rows never repeat one cover.
    const { tracks: songs, filled } = await backfillCovers(result.data.tracks);
    if (filled > 0) {
      onProgress?.(95, `Fetched artwork for ${filled} of ${songs.length} tracks...`);
    }

    return {
      success: true,
      importedData: {
        ...result.data,
        source,
        songs
      }
    };
  }, []);

  const handleResyncPlaylist = useCallback(async (playlist) => {
    if (!playlist?.sourceUrl || resyncingPlaylistId) return;
    setResyncingPlaylistId(playlist.id);
    try {
      const outcome = await fetchAndPreparePlaylist(playlist.sourceUrl);
      if (!outcome.success) {
        showToast(describeImportFailure(outcome.result), { tone: 'error' });
        return;
      }

      const { playlists: next, playlist: updated } = refreshImportedPlaylist(
        playlists,
        playlist.id,
        outcome.importedData,
        playlist.sourceUrl
      );
      commitLibraryChange(next, playlist.id);
      if (updated) {
        showToast(`Synced "${updated.name}" (${updated.songs.length} songs)`);
      }
    } finally {
      setResyncingPlaylistId(null);
    }
  }, [commitLibraryChange, fetchAndPreparePlaylist, playlists, resyncingPlaylistId]);

  const resolveSpotifyTrackForImport = useCallback(async (url) => {
    const meta = await fetchSpotifyTrack(url);
    if (!meta.success) {
      return {
        success: false,
        error: TRACK_IMPORT_FAILURE_MESSAGES[meta.reason] || `Import failed (${meta.reason}).`
      };
    }
    const query = [meta.track.artist, meta.track.title].filter(Boolean).join(' ');
    const found = await searchSongs(query);
    const match = found.success ? found.results[0] : null;
    if (!match) {
      return {
        success: false,
        error: TRACK_IMPORT_FAILURE_MESSAGES['search-failed']
      };
    }
    const song = {
      ...match,
      artist: match.artist || meta.track.artist || 'Unknown Artist',
      cover: meta.track.cover || match.cover
    };
    return {
      success: true,
      data: {
        name: song.title,
        owner: song.artist,
        cover: song.cover,
        description: 'Imported from Spotify',
        source: 'Spotify',
        via: 'spotify-oembed',
        tracks: [song]
      }
    };
  }, []);

  const handleImportSubmit = useCallback(async (event) => {
    event.preventDefault();
    if (importing) return;

    const urls = extractImportUrls(importUrl);
    if (urls.length === 0) {
      setImportError('Paste at least one valid playlist or video link.');
      return;
    }

    const customName = importPlaylistName.trim();
    const isExistingTarget = importTargetMode === 'existing' && playlists.length > 0;

    // Single Spotify track link with no playlist destination keeps instant-play behavior.
    if (urls.length === 1 && !isExistingTarget && !customName && extractSpotifyTrackId(urls[0])) {
      await importTrackLink(urls[0]);
      return;
    }

    // Single non-Spotify-track link targeting a brand-new playlist with default naming
    // preserves existing re-sync-by-sourceUrl behavior.
    if (urls.length === 1 && !isExistingTarget && !customName && !extractSpotifyTrackId(urls[0])) {
      const url = urls[0];
      const existing = findPlaylistBySourceUrl(playlists, url);
      setImporting(true);
      setImportError('');

      const outcome = await fetchAndPreparePlaylist(url, (pct, text) => {
        setImportProgress(pct);
        setImportStatusText(text);
      });

      if (!outcome.success) {
        console.warn('[Import] Import failed:', outcome.result.reason, outcome.result.message);
        setImporting(false);
        setImportProgress(0);
        setImportStatusText('');
        setImportError(describeImportFailure(outcome.result));
        return;
      }

      const { importedData } = outcome;
      let targetPlaylist;
      if (existing) {
        const refreshed = refreshImportedPlaylist(playlists, existing.id, importedData, url);
        commitLibraryChange(refreshed.playlists, existing.id);
        targetPlaylist = refreshed.playlist || existing;
        showToast(`Re-synced "${targetPlaylist.name}" (${targetPlaylist.songs.length} songs)`);
      } else {
        const importCount = playlists.filter(pl => pl.sourceUrl).length + 1;
        targetPlaylist = {
          id: `imported-${Date.now()}-${importCount}`,
          name: importedData.name || `${importedData.source} Playlist ${importCount}`,
          owner: importedData.owner,
          cover: importedData.cover,
          description: importedData.description || `Imported from ${importedData.source}`,
          songs: importedData.songs,
          trackTotal: importedData.trackTotal,
          tracksTruncated: importedData.tracksTruncated === true,
          sourceTrackLimit: importedData.sourceTrackLimit,
          source: importedData.source,
          sourceUrl: importedData.sourceUrl || url,
          importedVia: importedData.via
        };
        setPlaylists(prev => [...prev, targetPlaylist]);
      }

      setImporting(false);
      closeImportModal();
      openPlaylist(targetPlaylist);
      return;
    }

    // Multi-URL batch import, custom-named playlist creation, or appending to an existing playlist.
    setImporting(true);
    setImportError('');
    setImportProgress(5);

    const mergedTracks = [];
    const seenTrackIds = new Set();
    let batchDuplicates = 0;
    let failedCount = 0;
    let firstError = '';
    let firstMeta = null;

    for (let i = 0; i < urls.length; i += 1) {
      const currentUrl = urls[i];
      const basePct = Math.round(((i) / urls.length) * 80) + 5;
      setImportProgress(basePct);
      setImportStatusText(
        urls.length > 1
          ? `Importing ${i + 1} of ${urls.length}...`
          : `Fetching ${detectSource(currentUrl)} metadata...`
      );

      let tracks = [];
      let meta = null;
      let errMsg = '';

      if (extractSpotifyTrackId(currentUrl)) {
        const resolved = await resolveSpotifyTrackForImport(currentUrl);
        if (resolved.success) {
          tracks = resolved.data.tracks;
          meta = resolved.data;
        } else {
          errMsg = resolved.error;
        }
      } else {
        let parsed;
        try {
          parsed = await parsePlaylist(currentUrl);
        } catch (error) {
          parsed = { success: false, reason: 'bridge-threw', message: error?.message };
        }
        if (parsed.success) {
          tracks = parsed.data.tracks || [];
          meta = { ...parsed.data, source: detectSource(currentUrl) };
        } else {
          errMsg = describeImportFailure(parsed);
        }
      }

      if (errMsg || tracks.length === 0) {
        failedCount += 1;
        if (!firstError) firstError = errMsg || 'No playable tracks found for link.';
        continue;
      }

      if (!firstMeta && meta) firstMeta = meta;
      for (const track of tracks) {
        if (!track?.id) continue;
        if (seenTrackIds.has(track.id)) {
          batchDuplicates += 1;
          continue;
        }
        seenTrackIds.add(track.id);
        mergedTracks.push(sanitizeTrackForStorage(track));
      }
    }

    if (mergedTracks.length === 0) {
      setImporting(false);
      setImportProgress(0);
      setImportStatusText('');
      setImportError(firstError || 'Could not import any tracks from those links.');
      return;
    }

    setImportProgress(90);
    setImportStatusText(`Preparing ${mergedTracks.length} track${mergedTracks.length === 1 ? '' : 's'}...`);
    const { tracks: coveredSongs } = await backfillCovers(mergedTracks);

    if (isExistingTarget) {
      const targetId = importTargetPlaylistId || playlists[0]?.id;
      const { playlists: nextPlaylists, addedCount, skippedCount, playlist: updated } = addSongsToPlaylist(
        playlists,
        targetId,
        coveredSongs
      );
      if (addedCount > 0 && updated) {
        commitLibraryChange(nextPlaylists, targetId);
      }

      const totalSkipped = skippedCount + batchDuplicates;
      const summaryParts = [];
      if (addedCount > 0) {
        summaryParts.push(`Added ${addedCount} track${addedCount === 1 ? '' : 's'} to "${updated?.name || 'playlist'}"`);
      } else {
        summaryParts.push(`No new tracks added to "${updated?.name || 'playlist'}"`);
      }
      if (totalSkipped > 0) summaryParts.push(`${totalSkipped} duplicate${totalSkipped === 1 ? '' : 's'} skipped`);
      if (failedCount > 0) summaryParts.push(`${failedCount} link${failedCount === 1 ? '' : 's'} failed`);

      setImporting(false);
      closeImportModal();
      showToast(summaryParts.join(' • '));
      if (updated) openPlaylist(updated);
      return;
    }

    const importCount = playlists.filter(pl => pl.sourceUrl || pl.source).length + 1;
    const defaultName = urls.length > 1
      ? `${firstMeta?.source || 'YouTube'} Playlist ${importCount}`
      : (firstMeta?.name || `${firstMeta?.source || 'YouTube'} Playlist ${importCount}`);
    const firstCover = firstMeta?.cover || coveredSongs.find((s) => s?.cover)?.cover;
    const newPlaylist = {
      id: `imported-${Date.now()}-${importCount}`,
      name: customName || defaultName,
      owner: urls.length === 1 ? firstMeta?.owner : undefined,
      cover: firstCover,
      description: urls.length > 1
        ? `Imported from ${urls.length} links`
        : (firstMeta?.description || `Imported from ${firstMeta?.source || 'YouTube'}`),
      songs: coveredSongs,
      trackTotal: urls.length === 1 ? (firstMeta?.trackTotal ?? null) : null,
      tracksTruncated: urls.length === 1 && firstMeta?.tracksTruncated === true,
      sourceTrackLimit: urls.length === 1 ? (firstMeta?.sourceTrackLimit ?? null) : null,
      source: firstMeta?.source || 'YouTube',
      sourceUrl: urls.length === 1 ? (firstMeta?.sourceUrl || urls[0]) : undefined,
      importedVia: firstMeta?.via
    };

    setPlaylists(prev => [...prev, newPlaylist]);
    const summaryParts = [`Created "${newPlaylist.name}" (${coveredSongs.length} song${coveredSongs.length === 1 ? '' : 's'})`];
    if (batchDuplicates > 0) summaryParts.push(`${batchDuplicates} duplicate${batchDuplicates === 1 ? '' : 's'} skipped`);
    if (failedCount > 0) summaryParts.push(`${failedCount} link${failedCount === 1 ? '' : 's'} failed`);

    setImporting(false);
    closeImportModal();
    showToast(summaryParts.join(' • '));
    openPlaylist(newPlaylist);
  }, [
    closeImportModal,
    commitLibraryChange,
    fetchAndPreparePlaylist,
    importing,
    importPlaylistName,
    importTargetMode,
    importTargetPlaylistId,
    importTrackLink,
    importUrl,
    openPlaylist,
    playlists,
    resolveSpotifyTrackForImport
  ]);

  const handleSearchChange = useCallback((event) => setSearchQuery(event.target.value), []);

  // Clearing takes the results with it: they belong to the query that is now
  // gone, and leaving them would show a result list under an empty input.
  const handleClearSearch = useCallback(() => {
    searchRequestRef.current += 1;
    setSearchQuery('');
    setSearchResults([]);
    setSearchError(null);
    setSearchErrorDetail(null);
    setSearchStatus('idle');
    // Typing the same query again has to search again.
    lastSearchedRef.current = '';
    // Keep the caret in the field so the next word can be typed immediately.
    searchInputRef.current?.focus();
  }, []);

const hasSearchQuery = searchQuery.trim() !== '';

const runSearch = useCallback(async (queryArg, { recordHistory = false, force = false } = {}) => {
    const query = String(queryArg ?? searchQuery).trim();
    if (!query) return;

    if (recordHistory) {
      setSearchHistory(rememberSearch(query));
    }

    const isSameQuery = query === lastSearchedRef.current;
    if (!force && searchStatus === 'loading' && (isSameQuery || !recordHistory)) return;
    if (!force && searchStatus === 'done' && isSameQuery) return;

    lastSearchedRef.current = query;

    const requestId = ++searchRequestRef.current;
    setSearchStatus('loading');
    setSearchError(null);
    setSearchErrorDetail(null);

    const result = await searchSongs(query);
    if (requestId !== searchRequestRef.current) return;
    if (result.success) {
      setSearchResults(result.results);
      setSearchStatus('done');
      return;
    }
    setSearchResults([]);
    setSearchError(result.reason);
    setSearchErrorDetail(result.message || null);
    setSearchStatus('error');
}, [searchQuery, searchStatus]);

  // Re-running a remembered query.
  //
  // Declared after runSearch on purpose: this dependency array is evaluated
  // during render, so naming a `const` before its own initialiser would throw
  // a ReferenceError on every render and the app would never mount.
  const handlePickSearchHistory = useCallback((entry) => {
    setSearchQuery(entry);
    goToView('search');
    runSearch(entry, { recordHistory: true });
  }, [goToView, runSearch]);

  const handleRetrySearch = useCallback(() => {
    if (searchQuery.trim()) {
      lastSearchedRef.current = '';
      runSearch(searchQuery, { recordHistory: false, force: true });
    }
  }, [runSearch, searchQuery]);

  const handleClearSearchHistory = useCallback(() => {
    setSearchHistory(clearSearchHistory());
  }, []);

  // Search-as-you-type. The pause keeps a burst of keystrokes to one lookup,
  // and waiting out an in-flight search means a query typed while the last one
  // was running is picked up instead of dropped. `lastSearchedRef` stops the
  // effect from looping once the search it just ran has finished.
  const INSTANT_SEARCH_MIN = 2;
  const INSTANT_SEARCH_DELAY_MS = 400;

  useEffect(() => {
    const query = searchQuery.trim();
    if (query.length < INSTANT_SEARCH_MIN) return;
    if (searchStatus === 'loading' || query === lastSearchedRef.current) return;

    const timer = setTimeout(() => {
      // Pull the user into the results only from a view that is about browsing;
      // yanking them out of a playlist they are reading would be rude.
      if (currentView === 'home' || currentView === 'search') goToView('search');
      runSearch(query, { recordHistory: false });
    }, INSTANT_SEARCH_DELAY_MS);

    return () => clearTimeout(timer);
  }, [currentView, goToView, runSearch, searchQuery, searchStatus]);

  const handleSearchSubmit = useCallback((event) => {
    event?.preventDefault?.();
    const trimmed = searchQuery.trim();
    if (!trimmed) return;
    goToView('search');
    runSearch(trimmed, { recordHistory: true });
  }, [goToView, runSearch, searchQuery]);

  const handleSearchKeyDown = useCallback((event) => {
    if (event.key === 'Escape') {
      if (searchQuery) handleClearSearch();
      return;
    }
    if (event.key !== 'Enter') return;
    handleSearchSubmit(event);
  }, [handleClearSearch, handleSearchSubmit, searchQuery]);

    // Search results are their own queue, and playback starts from the row the
  // user actually clicked rather than the top of the list.
  const handlePlaySearchResult = useCallback((song) => {
    selectTrack(song, searchResults);
  }, [selectTrack, searchResults]);

// One slot on the home view, fed by two sources. Recommendations win when they
  // are ready, and when they cannot be built the trending list stands in.
  const showingRecommendations = recommendationStatus === 'done';

  // 'idle' and 'loading' are not the same thing and must not be rendered the
  // same way. 'idle' means there is nothing to personalise from at all - no plays
  // recorded yet - and trending really is the right answer there. 'loading' means
  // the answer is on its way, so the slot waits under the "For You" heading
  // instead of showing something else: trending answers in a second or two,
  // recommendations take the length of six searches. The history counts as still
  // in flight until the file has been read, so the list does not change under
  // the user the moment it arrives.
  const personalizationReady = historyLoaded && playlistsStatus !== 'loading';
  const recommendationsPending = recommendationStatus === 'loading' || !personalizationReady;

  const homeStatus = showingRecommendations ? 'done' : (recommendationsPending ? 'loading' : trendingStatus);
  // Only ever read while the slot is 'done', so the pending state never has to
  // pick between the two lists.
  const homeTracks = showingRecommendations ? visibleRecommendations : trendingTracks;
  // The only failure that reaches the error branch is trending's: a failed
  // recommendation falls back to the trending list and says so under the
  // heading instead.
  const homeMessage = TRENDING_FAILURE_MESSAGES[trendingError];

  const handlePlayHomeTrack = useCallback((song) => {
    selectTrack(song, homeTracks);
  }, [selectTrack, homeTracks]);

  // Only fetched for the home view, and the main process caches for five
  // minutes, so moving between views does not re-hammer a public instance.
  useEffect(() => {
    if (introBlocking || currentView !== 'home' || trendingStatus !== 'loading') return undefined;

    let cancelled = false;
    fetchTrendingMusic().then(result => {
      if (cancelled) return;
      if (result.success) {
        setTrendingTracks(result.results);
        setTrendingStatus('done');
        return;
      }
      setTrendingTracks([]);
      setTrendingError(result.reason);
      setTrendingStatus('error');
    });

    return () => { cancelled = true; };
  }, [currentView, introBlocking, trendingStatus]);

  // What to search for when building "For You".
  //
  // Artists only. The list used to end with recent search queries on the theory
  // that an unrecognised string is still worth searching - but the main process
  // now checks every seed against a real artist database, and a query like "nu"
  // matches a real artist called Nu and takes a seed slot away from a listener
  // who actually played Hindia. A query is not an artist, so it is not sent as
  // one.
  //
  // Five rather than three, because some of these are channels rather than
  // artists ("Jalão Tetha Sujud", "Find Your Lyrics") and are dropped on the way
  // in. Three candidates could leave one artist standing.
  const recommendationSeeds = useMemo(() => {
    const isValidSeedArtist = (name) => {
      const key = artistKey(name);
      return Boolean(key) && key !== 'unknown artist';
    };

    const seeds = [];
    const seen = new Set();
    const appendCandidates = (candidates) => {
      for (const candidate of candidates) {
        if (seeds.length >= SEED_ARTIST_COUNT) break;
        if (!isValidSeedArtist(candidate?.name)) continue;
        const key = artistKey(candidate.name);
        if (seen.has(key)) continue;
        seen.add(key);
        seeds.push(candidate);
      }
    };

    // Primary: finished listens (30s+), topped up immediately from started tracks
    // and library/imported playlists so recommendations work right away.
    appendCandidates(topArtists(listenedTracks, SEED_ARTIST_COUNT * 2));
    if (seeds.length < SEED_ARTIST_COUNT) {
      appendCandidates(topArtists(playedEntries, SEED_ARTIST_COUNT * 2));
    }
    if (seeds.length < SEED_ARTIST_COUNT) {
      const librarySongs = [];
      for (const playlist of playlists) {
        if (!Array.isArray(playlist?.songs)) continue;
        for (const song of playlist.songs) {
          if (isValidSeedArtist(song?.artist)) librarySongs.push(song);
        }
      }
      if (librarySongs.length > 0) {
        appendCandidates(topArtists(librarySongs, SEED_ARTIST_COUNT * 2));
      }
    }

    return seeds;
  }, [listenedTracks, playedEntries, playlists]);

  // Recommendations rebuild when the seeds change, not just once per session:
  // hearing new music should move the feed. The signature is the joined seed
  // list, so this costs a string join and compares as one value. The play
  // counts are part of it: the same artist played more often is a different
  // taste, and the feed is shared out by those counts.
  const seedSignature = recommendationSeeds
    .map((seed) => `${seed.name}:${seed.plays}`)
    .join(' ');

  // Nothing to personalise from: both history and playlists are empty, so the
  // section shows global trending instead of personal picks.
  const noPersonalPicks = personalizationReady && recommendationSeeds.length === 0;

  useEffect(() => {
    if (introBlocking || currentView !== 'home' || !personalizationReady) return undefined;

    // No seeds means there is nothing to personalise from: the history was
    // cleared, or there never was one. The slot goes back to the fallback
    // instead of keeping the recommendations it was built from - a cleared
    // history used to leave the old list on screen under a heading that still
    // claimed it was based on that history.
    if (!seedSignature) {
      setRecommendedTracks([]);
      setRecommendationError(null);
      setRecommendationStatus('idle');
      return;
    }

    let cancelled = false;
    // Functional on purpose. Setting the status unconditionally dropped the slot
    // back to pending every time currentView came back to 'home', so the section
    // blinked between the two headings on every visit. Keeping a finished result
    // on screen while it is re-checked costs nothing: the main process answers
    // from its own cache in milliseconds when the seeds have not changed.
    // A functional update means recommendationStatus is not a dependency here,
    // so this cannot retrigger the effect that set it.
    setRecommendationStatus((previous) => (previous === 'done' ? previous : 'loading'));
    setRecommendationError(null);

    fetchRecommendations(recommendationSeeds, {
      // Everything already heard, so the feed never leads with what is playing.
      // The played list, not the listen list: a song that was skipped after a
      // few seconds has still been heard.
      ids: playedIds,
      keys: playedKeys
    }).then(result => {
      if (cancelled) return;
      if (result.success) {
        setRecommendedTracks(result.results);
        setRecommendationStatus('done');
        return;
      }
      setRecommendedTracks([]);
      setRecommendationError(result.reason);
      setRecommendationStatus('error');
    });

    return () => { cancelled = true; };
  }, [currentView, introBlocking, personalizationReady, seedSignature]);

  const handleClearListenHistory = useCallback(() => {
    // The only destructive action in the app that wiped data without asking.
    // The history is the only source of the "For You" seeds, so it is not
    // something a stray click should throw away.
    if (!window.confirm('Forget everything you have listened to? This cannot be undone.')) return;
    clearListenHistory().then((history) => {
      setListenedTracks(history?.plays || []);
      setPlayedEntries(history?.played || []);
      showToast('Listening history cleared');
    });
  }, []);

  const handleRetryTrending = useCallback(() => {
    setTrendingStatus('loading');
    setTrendingError(null);
  }, []);

  // Adding a song always goes through the one pure rule, so Liked Songs,
  // custom playlists and persistence cannot drift apart.
  //
  // selectedPlaylist is a snapshot rather than an id, so it has to be refreshed
  // from the new library here too: adding to the playlist that is currently open
  // would otherwise leave its header count and its rows stale.
  const handleAddToPlaylist = useCallback((playlistId, song) => {
    const { playlists: next, added, playlist } = addSongToPlaylist(playlists, playlistId, song);
    if (!added) return;
    commitLibraryChange(next, playlistId);
    showToast(`Added to ${playlist?.name || 'playlist'}`);
  }, [commitLibraryChange, playlists]);

  const handleAddToLiked = useCallback((song) => {
    handleAddToPlaylist(LIKED_SONGS_ID, song);
  }, [handleAddToPlaylist]);

  // Row menus: liked state for every row at once, so the list does not scan the
  // Liked Songs playlist once per row on every render.
  const likedIds = useMemo(() => {
    const liked = playlists.find((playlist) => playlist?.id === LIKED_SONGS_ID);
    return new Set((liked?.songs || []).map((song) => song?.id).filter(Boolean));
  }, [playlists]);

  const handleAddToQueue = useCallback((song) => {
    if (!audioPlayer.addToQueue(song)) return;
    showToast(`Added to Queue: ${song.title}`);
  }, []);

  // The row menu talks about "this playlist", so the row's own playlist id is
  // read from the menu state rather than passed through the tree again.
  const handleRemoveFromPlaylist = useCallback((song) => {
    if (!selectedPlaylist) return;
    handleDeleteSong(selectedPlaylist.id, song);
  }, [handleDeleteSong, selectedPlaylist]);

  // iTunes hits have no source page, so the search URL is the link to copy.
  const handleCopyLink = useCallback(async (song) => {
    const link = song?.sourcePageUrl
      || `https://www.youtube.com/results?search_query=${encodeURIComponent(`${song?.artist || ''} ${song?.title || ''}`.trim())}`;
    try {
      await copyTextToClipboard(link);
      showToast('Link copied');
    } catch {
      showToast('Could not copy the link', { tone: 'error' });
    }
  }, []);

  const handleSharePlaylist = useCallback(async (playlist) => {
    if (!playlist || sharingPlaylistId) return;
    if (!Array.isArray(playlist.songs) || playlist.songs.length === 0) {
      showToast('Add at least one song before sharing this playlist', { tone: 'error' });
      return;
    }

    const fingerprint = playlistShareFingerprint(playlist);
    if (playlist.shareUrl && playlist.shareFingerprint === fingerprint) {
      try {
        await copyTextToClipboard(playlist.shareUrl);
        showToast('Playlist link copied');
      } catch {
        showToast('Could not copy the playlist link', { tone: 'error' });
      }
      return;
    }

    setSharingPlaylistId(playlist.id);
    try {
      const result = await shareKymoPlaylist(playlist);
      if (!result.ok) {
        const message = result.reason === 'timeout'
          ? 'Sharing timed out. Try again.'
          : result.reason === 'network-error'
            ? 'Could not reach the share server. Check your connection.'
            : result.reason === 'empty-playlist'
              ? 'Add at least one song before sharing this playlist'
              : 'Could not share playlist. Try again.';
        showToast(message, { tone: 'error' });
        return;
      }

      setPlaylists((prev) => prev.map((pl) => (
        pl.id === playlist.id
          ? { ...pl, shareUrl: result.url, shareFingerprint: fingerprint }
          : pl
      )));
      setSelectedPlaylist((prev) => (
        prev?.id === playlist.id
          ? { ...prev, shareUrl: result.url, shareFingerprint: fingerprint }
          : prev
      ));

      try {
        await copyTextToClipboard(result.url);
        showToast('Playlist link copied');
      } catch {
        showToast('Playlist shared, but could not copy link', { tone: 'error' });
      }
    } finally {
      setSharingPlaylistId(null);
    }
  }, [sharingPlaylistId]);

  // Liking is a toggle, not an add: it reads and writes the same playlist that
  // addSongToPlaylist owns, so the heart can never disagree with the library.
  const isCurrentTrackLiked = useMemo(
    () => Boolean(currentTrack) && isSongInPlaylist(playlists, LIKED_SONGS_ID, currentTrack),
    [currentTrack, playlists]
  );

  const handleToggleLiked = useCallback((song) => {
    if (isSongInPlaylist(playlists, LIKED_SONGS_ID, song)) {
      const { playlists: next, removed } = removeSongFromPlaylist(playlists, LIKED_SONGS_ID, song);
      if (!removed) return;
      commitLibraryChange(next, LIKED_SONGS_ID);
      showToast('Removed from Liked Songs');
      return;
    }
    handleAddToLiked(song);
  }, [commitLibraryChange, handleAddToLiked, playlists]);

  const handleOpenExternal = useCallback(async (url) => {
    const result = await openExternalUrl(url);
    if (!result.ok) showToast('That link could not be opened', { tone: 'error' });
  }, []);

  const handleOpenDonateModal = useCallback(() => setShowDonateModal(true), []);
  const handleCloseDonateModal = useCallback(() => setShowDonateModal(false), []);

  const handleEditPlaylist = useCallback((playlist) => {
    if (!playlist || playlistsStatus === 'loading') return;
    setPlaylistBeingEdited(playlist);
  }, [playlistsStatus]);

  const handleCloseEditPlaylist = useCallback(() => setPlaylistBeingEdited(null), []);

  const handleSavePlaylist = useCallback((changes) => {
    const { playlists: next, updated, error } = updatePlaylist(playlists, playlistBeingEdited.id, changes);
    if (error) return { error };
    // Nothing actually changed: keep the dialog open rather than reporting a
    // save that did not happen.
    if (!updated) return { error: 'no-changes' };

    commitLibraryChange(next, playlistBeingEdited.id);
    setPlaylistBeingEdited(null);
    showToast(`Saved ${String(changes.name || playlistBeingEdited.name).trim()}`);
    return { error: null };
  }, [commitLibraryChange, playlistBeingEdited, playlists]);

  return (
    <div className={`app-shell${showLyrics ? ' is-immersive' : ''}${introBlocking ? ' is-intro-blocking' : ''}`}>
      {introPhase !== 'done' && (
        <div
          className={`kymo-intro-splash${introPhase === 'fading' ? ' is-fading' : ''}`}
          aria-hidden="true"
        >
          <div className={`kymo-intro-content${introPhase !== 'waiting' ? ' is-active' : ''}`}>
            <KymoLogo size={76} mode="intro" animate={introPhase !== 'waiting'} />
            <span className="kymo-intro-wordmark">Kymo</span>
          </div>
        </div>
      )}

      {/* Ambient backdrop: mounted after the intro splash finishes so Android
          WebView does not run blur canvas + style recalcs during the reveal. */}
      {!introBlocking && <AmbientBackground />}

      {/* Title Bar (Clean & Minimalist Drag Area) */}
      <div className="title-bar">
        <div className="title-bar-brand">
          <KymoLogo size={16} mode="static" />
          <span className="title-bar-title">Kymo</span>
        </div>
        <div className="title-bar-actions">
          <button className="window-button" onClick={() => window.siddtifyApi?.window.minimize()} aria-label="Minimize">&#x2012;</button>
          <button className="window-button" onClick={() => window.siddtifyApi?.window.maximize()} aria-label="Maximize">&#x25FB;</button>
          <button className="window-button window-button-close" onClick={() => window.siddtifyApi?.window.close()} aria-label="Close">&#x2715;</button>
        </div>
      </div>

      {/* Main Layout */}
      <div className="app-layout">
        <Sidebar
          playlists={playlists}
          playlistsLoaded={playlistsStatus !== 'loading'}
          currentView={currentView}
          selectedPlaylist={selectedPlaylist}
          onNavigate={handleNavigate}
          onShowImportModal={handleShowImportModal}
          onShowDonateModal={handleOpenDonateModal}
          onDeletePlaylist={handleDeletePlaylist}
          onEditPlaylist={handleEditPlaylist}
        />

        <div className="app-content">
          {showLyrics ? (
            <LyricsView track={currentTrack} onClose={handleCloseLyrics} />
          ) : (
            <div className="glass-strong animate-fadeIn app-view" data-view={currentView}>
              <div className="app-view-scroll">
              {/* Top Bar */}
              <div className="app-view-topbar">
                <div className="app-view-tabs">
                  <button className="btn-glass" onClick={() => goToView('home')}>Explore</button>
                  <button className="btn-glass" onClick={() => goToView('library')}>Library</button>
                  <button className="btn-glass app-create-playlist" onClick={handleOpenCreatePlaylist}>
                    <Plus size={14} />
                    <span>New Playlist</span>
                  </button>
                </div>

                <form className={`app-search${hasSearchQuery ? ' has-clear' : ''}`} role="search" onSubmit={handleSearchSubmit}>
                  <Search size={16} color="var(--text-muted)" aria-hidden="true" />
                  <input
                    ref={searchInputRef}
                    type="text"
                    enterKeyHint="search"
                    placeholder="Search songs, artists..."
                    aria-label="Search songs and artists"
                    value={searchQuery}
                    onChange={handleSearchChange}
                    onKeyDown={handleSearchKeyDown}
                  />
                  {hasSearchQuery && (
                    <button
                      type="button"
                      className="app-search-clear"
                      onClick={handleClearSearch}
                      aria-label="Clear search"
                      title="Clear search"
                    >
                      <X size={13} />
                    </button>
                  )}
                </form>
              </div>

              {currentView === 'home' && (
                <div className="app-view-body app-view-body-home">
                  <header className="mobile-home-header">
                    <div className="mobile-home-brand">
                      <KymoLogo size={28} />
                      <div className="mobile-home-titles">
                        <span className="mobile-home-eyebrow">Kymo</span>
                        <h1 className="mobile-home-greeting">{getGreeting()}</h1>
                      </div>
                    </div>
                    <div className="mobile-home-actions">
                      <button
                        type="button"
                        className="btn-glass mobile-icon-pill"
                        onClick={handleOpenDonateModal}
                        aria-label="Support Kymo"
                        title="Support Kymo"
                      >
                        <Coffee size={18} />
                      </button>
                      <button
                        type="button"
                        className="btn-glass mobile-icon-pill"
                        onClick={handleOpenCreatePlaylist}
                        aria-label="New Playlist"
                        title="New Playlist"
                      >
                        <Plus size={18} />
                      </button>
                      <button
                        type="button"
                        className="btn-glass mobile-icon-pill"
                        onClick={handleShowImportModal}
                        aria-label="Import Playlist"
                        title="Import Playlist"
                      >
                        <PlusSquare size={18} />
                      </button>
                    </div>
                  </header>

                  <div className="mobile-home-chips" role="group" aria-label="Home sections">
                    {[
                      { id: 'all', label: 'All' },
                      { id: 'recent', label: 'Recent' },
                      { id: 'playlists', label: 'Playlists' },
                      { id: 'foryou', label: 'For You' }
                    ].map((chip) => (
                      <button
                        key={chip.id}
                        type="button"
                        aria-pressed={mobileHomeFilter === chip.id}
                        className={`mobile-filter-chip${mobileHomeFilter === chip.id ? ' is-active' : ''}`}
                        onClick={() => setMobileHomeFilter(chip.id)}
                      >
                        {chip.label}
                      </button>
                    ))}
                  </div>

                  {/* Hero Banner */}
                  <div className="home-banner">
                    <div className="home-banner-text">
                      <span className="home-banner-eyebrow">CURATED PLAYLIST</span>
                      <h1 className="home-banner-title">Discover New Sounds &amp; Ambient Beats</h1>
                      <p className="home-banner-subtitle">Immerse yourself in high-definition audio with true glassmorphism UI.</p>
                      <div className="home-banner-actions">
                        <button className="btn-primary" disabled={homeTracks.length === 0} onClick={() => homeTracks[0] && handlePlayHomeTrack(homeTracks[0])}>Play Now</button>
                        <button className="btn-glass" onClick={handleShowImportModal}>Import Playlist</button>
                      </div>
                    </div>
                    {currentTrack?.cover ? (
                      <img src={currentTrack.cover} alt="" className="home-banner-cover" />
                    ) : (
                      <div className="cover-placeholder">
                        <Music size={72} color="var(--text-muted)" />
                      </div>
                    )}
                  </div>

                  {/* Recently Played Compact Grid */}
                  <section
                    className="home-recently-played"
                    data-mobile-hidden={mobileHomeFilter !== 'all' && mobileHomeFilter !== 'recent' ? 'true' : undefined}
                  >
                    <h2 className="home-greeting">{getGreeting()}</h2>
                    {recentTracks.length > 0 ? (
                      <div className="home-recent-grid">
                        {recentTracks.map((track, idx) => (
                          <div
                            key={`recent-${track.id}-${idx}`}
                            className="home-recent-card"
                            role="button"
                            tabIndex={0}
                            onClick={() => selectTrack(track, recentTracks)}
                            onKeyDown={event => {
                              if (event.key === 'Enter' || event.key === ' ') {
                                event.preventDefault();
                                selectTrack(track, recentTracks);
                              }
                            }}
                          >
                            <img
                              src={track.cover || MUSIC_PLACEHOLDER}
                              alt={track.title || ''}
                              className="home-recent-cover"
                              onError={event => { event.currentTarget.onerror = null; event.currentTarget.src = MUSIC_PLACEHOLDER; }}
                            />
                            <div className="home-recent-info">
                              <h4 className="home-recent-title">{track.title || track.name || 'Unknown Track'}</h4>
                              <p className="home-recent-artist">{track.artist || track.subtitle || 'Unknown Artist'}</p>
                            </div>
                            <button className="home-recent-play" onClick={(e) => { e.stopPropagation(); selectTrack(track, recentTracks); }}>
                              <Play size={20} fill="currentColor" />
                            </button>
                          </div>
                        ))}
                      </div>
                    ) : (
                      /* The greeting stays even with nothing to show: the
                         section vanishing took the welcome with it. */
                      <p className="home-section-subtitle">Play something and it will show up here.</p>
                    )}
                  </section>

                  {/* Playlists Carousel with Navigation */}
                  <section
                    className="home-section"
                    data-mobile-hidden={mobileHomeFilter !== 'all' && mobileHomeFilter !== 'playlists' ? 'true' : undefined}
                  >
                    <div className="home-section-header">
                      <div className="home-section-titles">
                        <span className="home-section-subtitle">Your collection</span>
                        <h2 className="home-section-title">Playlists</h2>
                      </div>
                      <button className="home-section-show-all" onClick={() => goToView('library')}>Show all</button>
                    </div>
                    <div className="home-carousel-wrapper group">
                      <div className="home-carousel scroll-smooth" ref={playlistCarouselRef}>
                        {playlists.map(pl => (
                          <div
                            key={pl.id}
                            className="home-carousel-card"
                            role="button"
                            tabIndex={0}
                            onClick={() => openPlaylist(pl)}
                            onKeyDown={event => {
                              if (event.key === 'Enter' || event.key === ' ') {
                                event.preventDefault();
                                openPlaylist(pl);
                              }
                            }}
                          >
                            <div className="home-carousel-cover-wrap">
                              <img src={playlistCover(pl) || MUSIC_PLACEHOLDER} alt="" className="home-carousel-cover" />
                              <button className="home-carousel-play" onClick={(e) => { e.stopPropagation(); openPlaylist(pl); }}>
                                <Play size={20} fill="currentColor" />
                              </button>
                            </div>
                            <h3 className="home-carousel-title">{pl.name}</h3>
                            <p className="home-carousel-description">{pl.description}</p>
                          </div>
                        ))}
                      </div>
                      <button 
                        className="home-carousel-nav home-carousel-nav-left"
                        onClick={() => handleCarouselScroll(playlistCarouselRef, 'left')}
                        aria-label="Scroll left"
                      >
                        ‹
                      </button>
                      <button 
                        className="home-carousel-nav home-carousel-nav-right"
                        onClick={() => handleCarouselScroll(playlistCarouselRef, 'right')}
                        aria-label="Scroll right"
                      >
                        ›
                      </button>
                    </div>
                  </section>

                  {/* For You / Trending Carousel with Navigation */}
                  <section
                    className="home-section"
                    data-mobile-hidden={mobileHomeFilter !== 'all' && mobileHomeFilter !== 'foryou' ? 'true' : undefined}
                  >
                    <div className="home-section-header">
                      <div className="home-section-titles">
                        <span className="home-section-subtitle">
                          {showingRecommendations
                            ? 'Based on your listening & library'
                            : noPersonalPicks
                              ? 'Trending globally'
                              : 'Popular right now'}
                        </span>
                        <h2 className="home-section-title">
                          {!showingRecommendations && noPersonalPicks ? 'Popular Right Now' : 'For You'}
                        </h2>
                        {!showingRecommendations && recommendationStatus === 'error' ? (
                          <span className="home-section-subtitle">
                            {RECOMMENDATION_FAILURE_MESSAGES[recommendationError]
                              || RECOMMENDATION_FAILURE_MESSAGES['recommendation-unavailable']}
                          </span>
                        ) : !showingRecommendations && noPersonalPicks ? (
                          <span className="home-section-subtitle">
                            Play a song or import a playlist to personalize this feed.
                          </span>
                        ) : null}
                      </div>
                      {playedEntries.length > 0 && (
                        <button
                          className="app-section-clear"
                          onClick={handleClearListenHistory}
                          title="Forget what you have listened to"
                        >
                          Clear history
                        </button>
                      )}
                    </div>
                    {recommendationsPending && (
                      <div className="home-carousel" aria-hidden="true">
                        {Array.from({ length: HOME_SKELETON_CARDS }, (_, index) => (
                          <div key={`skeleton-${index}`} className="home-carousel-card skeleton-card">
                            <div className="skeleton-block skeleton-cover" />
                            <div className="skeleton-block skeleton-line" />
                            <div className="skeleton-block skeleton-line skeleton-line-short" />
                          </div>
                        ))}
                      </div>
                    )}
                    {homeStatus === 'loading' && !recommendationsPending && (
                      <p className="app-empty-state" role="status">Loading music...</p>
                    )}
                    {homeStatus === 'error' && (
                      <div className="app-empty-state">
                        {homeMessage || TRENDING_FAILURE_MESSAGES['trending-unavailable']}
                        <button className="btn-glass" onClick={handleRetryTrending} style={{ marginTop: '12px' }}>Try again</button>
                      </div>
                    )}
                    {homeStatus === 'done' && (
                      <div className="home-carousel-wrapper group">
                        <div className="home-carousel scroll-smooth" ref={trendingCarouselRef}>
                          {homeTracks.map(track => (
                            <div
                              key={track.id}
                              className="home-carousel-card"
                              role="button"
                              tabIndex={0}
                              onClick={() => handlePlayHomeTrack(track)}
                              onKeyDown={event => {
                                if (event.key === 'Enter' || event.key === ' ') {
                                  event.preventDefault();
                                  handlePlayHomeTrack(track);
                                }
                              }}
                            >
                              <div className="home-carousel-cover-wrap">
                                {track.cover
                                  ? <img
                                      src={track.cover}
                                      alt=""
                                      className="home-carousel-cover"
                                      loading="lazy"
                                      onError={event => { event.currentTarget.onerror = null; event.currentTarget.src = MUSIC_PLACEHOLDER; }}
                                    />
                                  : <div className="cover-placeholder"><Music size={40} color="var(--text-muted)" /></div>}
                                <button className="home-carousel-play" data-active={isSameTrack(track, currentTrack) || undefined} onClick={(e) => { e.stopPropagation(); handlePlayHomeTrack(track); }}>
                                  <Play size={20} fill="currentColor" />
                                </button>
                              </div>
                              <h3 className="home-carousel-title">{track.title}</h3>
                              <p className="home-carousel-description">{track.artist}</p>
                            </div>
                          ))}
                        </div>
                        <button 
                          className="home-carousel-nav home-carousel-nav-left"
                          onClick={() => handleCarouselScroll(trendingCarouselRef, 'left')}
                          aria-label="Scroll left"
                        >
                          ‹
                        </button>
                        <button 
                          className="home-carousel-nav home-carousel-nav-right"
                          onClick={() => handleCarouselScroll(trendingCarouselRef, 'right')}
                          aria-label="Scroll right"
                        >
                          ›
                        </button>
                      </div>
                    )}
                  </section>

                  </div>
              )}

              {currentView === 'search' && (
                <SearchView
                  query={searchQuery.trim()}
                  status={searchStatus}
                  error={searchError}
                  errorDetail={searchErrorDetail}
                  results={searchResults}
                  currentTrack={currentTrack}
                  onPlay={handlePlaySearchResult}
                  likedIds={likedIds}
                  offlineIds={offlineIds}
                  onToggleLiked={handleToggleLiked}
                  onMenu={rowMenu.toggleMenu}
                  history={searchHistory}
                  onPickHistory={handlePickSearchHistory}
                  onClearHistory={handleClearSearchHistory}
                  onRetry={handleRetrySearch}
                  onHint={handleHintTrack}
                  onCancelHint={handleCancelHint}
                />
               )}

              {currentView === 'library' && (
                <div className="app-view-body">
                  <div className="library-header">
                    <h1 className="app-view-title">Your Library</h1>
                    <div className="mobile-only-actions">
                      <button type="button" className="btn-glass" onClick={handleOpenCreatePlaylist}>
                        <Plus size={15} />
                        <span>New</span>
                      </button>
                      <button type="button" className="btn-glass" onClick={handleShowImportModal}>
                        <PlusSquare size={15} />
                        <span>Import</span>
                      </button>
                    </div>
                  </div>
                  <div className="card-grid">
                    {playlists.map(pl => (
                      <div key={pl.id} className="card-hover glass playlist-card" onClick={() => openPlaylist(pl)}>
                        <img src={playlistCover(pl) || undefined} alt="" className="playlist-card-cover" />
                        <h3 className="playlist-card-title">{pl.name}</h3>
                        <p className="playlist-card-description">{pl.description}</p>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {currentView === 'downloads' && (
                <div className="app-view-body">
                  <div className="playlist-header">
                    <div className="playlist-header-cover cover-placeholder">
                      <Download size={72} color="var(--text-muted)" />
                    </div>
                    <div className="playlist-header-text">
                      <span className="playlist-header-eyebrow">Offline Library</span>
                      <h1 className="playlist-header-name">Downloads</h1>
                      <p className="playlist-header-meta">
                        {offlineTracks.length} track{offlineTracks.length === 1 ? '' : 's'}
                        {offlineTracks.length > 0 && ` • ${(offlineTracks.reduce((sum, t) => sum + (t.bytes || 0), 0) / 1048576).toFixed(1)} MB`}
                      </p>
                      <div className="playlist-header-actions">
                        <button
                          className="btn-glass"
                          onClick={handleRemoveAllOffline}
                          disabled={offlineTracks.length === 0}
                        >
                          Remove all downloads
                        </button>
                      </div>
                    </div>
                  </div>

                  {offlineTracks.length > 0 ? (
                    <div className="song-list">
                      <div className="song-list-head">
                        <span className="song-index">#</span>
                        <span className="song-cover-spacer" />
                        <span className="song-meta">TITLE</span>
                        <span className="song-duration">TIME</span>
                        <span className="song-del-spacer" />
                      </div>
                      {offlineTracks.map((track, idx) => (
                        <SongRow
                          key={track.id}
                          track={track}
                          index={idx}
                          isActive={isSameTrack(track, currentTrack)}
                          isLiked={likedIds.has(track.id)}
                          isOffline={true}
                          onToggleLiked={handleToggleLiked}
                          onMenu={rowMenu.toggleMenu}
                          onSelect={(t) => selectTrack(t, offlineTracks)}
                          onHint={handleHintTrack}
                          onCancelHint={handleCancelHint}
                        />
                      ))}
                    </div>
                  ) : (
                    <div className="app-empty-state">
                      <Download size={40} />
                      <p>No offline tracks yet. Download playlists or individual songs to play without a connection.</p>
                    </div>
                  )}
                </div>
              )}

              {currentView === 'playlist' && (
                <div className="app-view-body">
                  {selectedPlaylist?.tracksTruncated
                    && Number(selectedPlaylist.trackTotal) > (selectedPlaylist.songs?.length ?? 0)
                    && toolStatus.canConnectSpotify && (
                    <div className="playlist-notice">
                      <span>
                        Showing {selectedPlaylist.songs?.length ?? 0} of {selectedPlaylist.trackTotal ?? '?'} songs.
                        {selectedPlaylist.sourceTrackLimit
                          ? ` This playlist was previously capped at ${selectedPlaylist.sourceTrackLimit} tracks by the embed fallback.`
                          : ''}{' '}
                        Re-sync to fetch the complete tracklist.
                      </span>
                      <div className="playlist-notice-actions">
                        {selectedPlaylist?.sourceUrl && (
                          <button
                            type="button"
                            className="btn-glass playlist-notice-btn"
                            onClick={() => handleResyncPlaylist(selectedPlaylist)}
                            disabled={resyncingPlaylistId === selectedPlaylist.id}
                          >
                            <RefreshCw size={14} className={resyncingPlaylistId === selectedPlaylist.id ? 'is-spinning' : ''} />
                            <span>{resyncingPlaylistId === selectedPlaylist.id ? 'Syncing...' : 'Re-sync Full Playlist'}</span>
                          </button>
                        )}
                        {toolStatus.canConnectSpotify && !toolStatus.spotifyConnected && (
                          <button
                            type="button"
                            className="btn-glass playlist-notice-btn"
                            onClick={handleConnectSpotify}
                            disabled={connectingSpotify}
                          >
                            <span>{connectingSpotify ? 'Connecting...' : 'Connect Spotify'}</span>
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  <button
                    type="button"
                    className="btn-glass mobile-back-btn"
                    onClick={() => goToView('library')}
                    aria-label="Back to Library"
                  >
                    <ChevronLeft size={18} />
                    <span>Library</span>
                  </button>

                  <div className="playlist-header">
                    {playlistCover(selectedPlaylist) ? (
                      <img src={playlistCover(selectedPlaylist)} alt="" className="playlist-header-cover" />
                    ) : (
                      <div className="playlist-header-cover cover-placeholder">
                        <Music size={72} color="var(--text-muted)" />
                      </div>
                    )}
                    <div className="playlist-header-text">
                      <span className="playlist-header-eyebrow">Playlist</span>
                      <h1 className="playlist-header-name">{selectedPlaylist?.name || 'Playlist'}</h1>
                       <p className="playlist-header-meta">
                         {selectedPlaylist?.owner && <strong className="playlist-header-owner">{selectedPlaylist.owner}</strong>}
                         {selectedPlaylist?.owner && ' • '}
                         {selectedPlaylist?.description || 'No playlist selected'}
                         {' • '}
                         {playlistSongs ? playlistSongs.length : 0} song{(playlistSongs?.length ?? 0) === 1 ? '' : 's'}
                         {selectedPlaylist?.source && ` • ${selectedPlaylist.source}`}
                         {selectedPlaylist?.trackTotal ? ` • ${selectedPlaylist.trackTotal} songs total` : ''}
                       </p>
                      <div className="playlist-header-actions">
                        <button
                          className="btn-primary playlist-play-all"
                          disabled={playableSongs.length === 0}
                          onClick={handlePlayAll}
                        >
                          Play All
                        </button>
                        <button
                          type="button"
                          className="btn-glass"
                          onClick={() => selectedPlaylist && openImportModalForPlaylist(selectedPlaylist.id)}
                          title="Add YouTube or Spotify links to this playlist"
                        >
                          <ListPlus size={15} aria-hidden="true" />
                          <span>Add Links</span>
                        </button>
                        <button
                          type="button"
                          className="btn-glass"
                          onClick={() => handleSharePlaylist(selectedPlaylist)}
                          disabled={!selectedPlaylist || Boolean(sharingPlaylistId) || (playlistSongs?.length ?? 0) === 0}
                          title="Create a shareable Kymo link and copy it"
                        >
                          {sharingPlaylistId === selectedPlaylist?.id
                            ? <Loader2 size={15} className="is-spinning" aria-hidden="true" />
                            : <Link2 size={15} aria-hidden="true" />}
                          <span>{sharingPlaylistId === selectedPlaylist?.id ? 'Sharing...' : 'Copy Link'}</span>
                        </button>
                        <button
                          className="btn-glass"
                          onClick={() => handleEditPlaylist(selectedPlaylist)}
                          title="Edit playlist name and description"
                        >
                          Edit
                        </button>
                        {selectedPlaylist?.sourceUrl && (
                          <button
                            className="btn-glass"
                            onClick={() => handleResyncPlaylist(selectedPlaylist)}
                            disabled={resyncingPlaylistId === selectedPlaylist.id}
                            title="Re-sync tracks from source playlist"
                          >
                            <RefreshCw size={15} className={resyncingPlaylistId === selectedPlaylist.id ? 'is-spinning' : ''} />
                            <span>{resyncingPlaylistId === selectedPlaylist.id ? 'Syncing...' : 'Sync'}</span>
                          </button>
                        )}
                        <button
                          className="btn-glass playlist-offline-button"
                          onClick={handleDownloadPlaylist}
                          disabled={playableSongs.length === 0 || offlineProgress !== null}
                          title={
                            offlineProgress
                              ? `Downloading ${offlineProgress.done} of ${offlineProgress.total}`
                              : 'Download this playlist so it plays without a connection'
                          }
                        >
                          {offlineProgress
                            ? <Loader2 size={15} className="is-spinning" />
                            : <Download size={15} />}
                          <span>
                            {offlineProgress
                              ? `Downloading ${offlineProgress.percent}%`
                              : 'Offline Mode'}
                          </span>
                        </button>
                        {offlineProgress?.total > 0 && (
                          <span className="playlist-offline-count">
                            {offlineProgress.done}/{offlineProgress.total}
                          </span>
                        )}
                        {selectedPlaylist && selectedPlaylist.id !== LIKED_SONGS_ID && (
                          <button
                            type="button"
                            className="btn-glass btn-danger-glass"
                            onClick={() => handleDeletePlaylist(selectedPlaylist.id)}
                            title="Delete this playlist"
                          >
                            <Trash2 size={15} />
                            <span>Delete</span>
                          </button>
                        )}
                        {selectedPlaylist && selectedPlaylist.id === LIKED_SONGS_ID && (playlistSongs?.length ?? 0) > 0 && (
                          <button
                            type="button"
                            className="btn-glass btn-danger-glass"
                            onClick={() => handleClearPlaylistSongs(selectedPlaylist.id)}
                            title="Clear all songs from Liked Songs"
                          >
                            <Trash2 size={15} />
                            <span>Clear</span>
                          </button>
                        )}

                      </div>
                    </div>
                  </div>

                  {playlistSongs ? (
                    <div className="song-list">
                      <div className="song-list-head">
                        <span className="song-index">#</span>
                        <span className="song-cover-spacer" />
                        <span className="song-meta">TITLE</span>
                        <span className="song-duration">TIME</span>
                        <span className="song-del-spacer" />
                      </div>
                      {playlistSongs.map((track, idx) => (
                        <SongRow
                          key={track.id}
                          track={track}
                          index={idx}
isActive={isSameTrack(track, currentTrack)}
                          isLiked={likedIds.has(track.id)}
                          isOffline={offlineIds.has(track.id)}

                          onToggleLiked={handleToggleLiked}
                          onMenu={rowMenu.toggleMenu}
                          onSelect={handlePlayPlaylistSong}
                          onHint={handleHintTrack}
                          onCancelHint={handleCancelHint}
                        />
                      ))}
                    </div>
                  ) : (
                    <div className="app-empty-state">
                      <Music size={40} />
                      <p>This playlist has no songs yet.</p>
                      <button className="btn-glass" onClick={handleShowImportModal}>Import a playlist</button>
                    </div>
                  )}
                </div>
              )}
              </div>
            </div>
          )}
        </div>
      </div>

      {storageError && (
        <div className="storage-notice" role="alert">
          <span>{storageError}</span>
          <button className="storage-notice-dismiss" onClick={handleDismissStorageError} aria-label="Dismiss storage warning">&times;</button>
        </div>
      )}

      <TrackErrorToast />
      <ToastHost />
      {!introBlocking && <UpdateBanner />}
      <PlayerBar
        showLyrics={showLyrics}
        onToggleLyrics={handleToggleLyrics}
        isLiked={isCurrentTrackLiked}
        onToggleLiked={handleToggleLiked}
        onOpenExternal={handleOpenExternal}
        onToggleQueue={handleToggleQueue}
      />

      {showQueue && <QueuePanel onClose={handleCloseQueue} />}

      {addMenu.menu && (
        <AddToPlaylistMenu
          anchor={addMenu.menu.anchor}
          track={addMenu.menu.track}
          playlists={customPlaylists}
          onAddToLiked={handleAddToLiked}
          onAddToPlaylist={handleAddToPlaylist}
          onClose={addMenu.closeMenu}
        />
      )}

      {rowMenu.menu && (
        <TrackMenu
          anchor={rowMenu.menu.anchor}
          track={rowMenu.menu.track}
          canRemove={Boolean(selectedPlaylist)}
          isOffline={offlineIds.has(rowMenu.menu.track?.id)}
          onAddToQueue={handleAddToQueue}
          onOpenPlaylistPicker={(track, anchor) => {
            rowMenu.closeMenu();
            addMenu.toggleMenu(track, anchor);
          }}
          onRemove={handleRemoveFromPlaylist}
          onCopyLink={handleCopyLink}
          onDownload={handleDownloadTrack}
          onRemoveDownload={handleRemoveOfflineTrack}
          onClose={rowMenu.closeMenu}
        />
      )}

      {showCreatePlaylist && (
        <CreatePlaylistDialog
          onCreate={handleCreatePlaylist}
          onClose={handleCloseCreatePlaylist}
        />
      )}

      {showDonateModal && (
        <DonateModal
          onOpenExternal={handleOpenExternal}
          onClose={handleCloseDonateModal}
        />
      )}

      {playlistBeingEdited && (
        <EditPlaylistDialog
          playlist={playlistBeingEdited}
          onSave={handleSavePlaylist}
          onClose={handleCloseEditPlaylist}
        />
      )}

      {showImportModal && (
        <ImportModal
          url={importUrl}
          onUrlChange={setImportUrl}
          playlists={playlists}
          targetMode={importTargetMode}
          onTargetModeChange={setImportTargetMode}
          targetPlaylistId={importTargetPlaylistId}
          onTargetPlaylistIdChange={setImportTargetPlaylistId}
          playlistName={importPlaylistName}
          onPlaylistNameChange={setImportPlaylistName}
          onSubmit={handleImportSubmit}
          onClose={closeImportModal}
          importing={importing}
          progress={importProgress}
          statusText={importStatusText}
          error={importError}
          toolStatus={toolStatus}
          canConnectSpotify={toolStatus.canConnectSpotify}
          connectingSpotify={connectingSpotify}
          onConnectSpotify={handleConnectSpotify}
          onDisconnectSpotify={handleDisconnectSpotify}
        />
      )}
    </div>
  );
}
