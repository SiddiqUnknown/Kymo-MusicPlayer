import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, Music, SlidersHorizontal } from 'lucide-react';
import { audioPlayer } from '../services/audioPlayer';
import { coverOf } from '../services/coverLookup';
import { fetchTrackLyrics, LYRICS_FAILURE_MESSAGES } from '../services/ipcBridge';
import { deriveWords, findActiveWord, wordHeat } from '../services/lyricWords';
import { findActiveIndex, toAudioTime, toLyricsTime } from '../services/lyricTiming';
import { MASTER_MISMATCH_SECONDS, OFFSET_MAX_SECONDS, readOffset, shouldRecheck, storeOffset } from '../services/lyricSync';

const OFFSET_STEP_SECONDS = 0.1;
// How long auto-centring stays out of the way after the user scrolls by hand.
const MANUAL_SCROLL_PAUSE_MS = 4000;

// A slowed or sped-up release is the same recording over a different length, so
// its lyrics need time-scaling to stay lined up with the audio.
const SPEED_MIN = 0.5;
const SPEED_MAX = 1.5;
const SPEED_STEP = 0.01;
// Only stretch when the two lengths really disagree. LRCLIB's duration is
// frequently a second or two off the player's own metadata, and scaling by even
// 0.6% would drift the lyrics by ~2s over a five-minute song. Real slowed and
// sped-up releases differ by 5% or more; 3% keeps that band clear of the noise.
const AUTO_RATIO_THRESHOLD = 0.03;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

const formatOffset = (seconds) => {
  const rounded = Math.round(seconds * 10) / 10;
  if (rounded === 0) return '0.0s';
  return `${rounded > 0 ? '+' : '-'}${Math.abs(rounded).toFixed(1)}s`;
};

const formatSpeed = (ratio) => `${ratio.toFixed(2)}x`;

/**
 * What the view shows while the track on screen has no lyrics of its own
 * loaded: the previous song's bag is never reused for it, so its lines cannot
 * appear under the new title.
 */
const NO_LYRICS = Object.freeze({
  key: null,
  lyrics: [],
  plain: null,
  status: 'loading',
  reason: null,
  source: null,
  match: null,
});

function lyricsEntry(key, { lyrics = [], plain = null, status = 'loading', reason = null, source = null, match = null } = {}) {
  return { key, lyrics, plain, status, reason, source, match };
}

/**
 * The lyrics bag for what the lookup came back with.
 *
 * One shape whichever lookup produced it, so the first lookup and the second
 * one - the one that matches the length that is really playing - travel the
 * same path.
 */
function lyricsFromResult(key, result) {
  const meta = {
    source: result?.source || null,
    match: result?.match || null,
    reason: result?.reason || null,
    autoOffset: result?.autoOffset || 0
  };

  if (result?.status === 'synced' && Array.isArray(result.lines) && result.lines.length > 0) {
    return lyricsEntry(key, { ...meta, lyrics: result.lines, status: 'ready' });
  }
  if (result?.status === 'plain' && result.plain) {
    return lyricsEntry(key, { ...meta, plain: result.plain, status: 'ready' });
  }
  return lyricsEntry(key, {
    ...meta,
    status: result?.status === 'instrumental' ? 'instrumental' : 'empty'
  });
}

/**
 * Lyrics for the current track.
 *
 * Timed lines are fetched from LRCLIB unless the track already ships lyrics of
 * its own. The active line is the only thing that changes as audio plays, so the
 * subscription stores just that index: `timeupdate` fires ~4x a second and would
 * otherwise re-render every line each time.
 */
export default function LyricsView({ track, onClose }) {
  // The song identity, from the player rather than from the object: resolving a
  // full-length stream replaces the track object with an equivalent one, and
  // keying on that identity would restart the lyrics of a song already on screen.
  const trackKey = track ? `${track.id ?? ''}|${track.title ?? ''}` : null;
  const embedded = Array.isArray(track?.lyrics) && track.lyrics.length > 0 ? track.lyrics : null;

  // One lyrics bag per song, stamped with the song it belongs to. A bag stamped
  // for any other track is not rendered at all, which is what keeps the header
  // and the lines under it in agreement: resetting inside an effect instead
  // paints the new title beside the previous song's lyrics for a frame.
  const [entry, setEntry] = useState(() => (
    embedded
      ? lyricsEntry(trackKey, { lyrics: embedded, status: 'ready', source: 'track' })
      : lyricsEntry(trackKey)
  ));
  // `match` says whether the timed lyrics are the version-specific (slowed,
  // sped-up, remix) ones or the canonical song, so the header can name them.
  const { lyrics, plain, status, reason, source, match } = entry.key === trackKey ? entry : NO_LYRICS;

  const [activeIndex, setActiveIndex] = useState(-1);
  const [activeWord, setActiveWord] = useState(-1);
  const [offset, setOffset] = useState(0);
  const [userRatio, setUserRatio] = useState(1);
  // The length LRCLIB timed its lyrics against, and the length actually
  // playing. Their ratio is what reveals a slowed or sped-up release.
  const [lrclibDuration, setLrclibDuration] = useState(0);
  const [audioDuration, setAudioDuration] = useState(0);
  // Whether the timed lyrics belong to a slowed or sped-up version. Only then
  // does a length difference mean the two recordings run at different speeds.
  const [speedVariant, setSpeedVariant] = useState(false);
  // The length of the stream that is really playing, once the resolver has
  // reported it. The lyrics are first looked up against the length of the
  // video the search found, and the resolver sometimes lands on a different
  // upload; the master of the lyrics has to be the one that matches what is
  // playing, or the lines sit a constant way behind the voice.
  const [playDuration, setPlayDuration] = useState(0);
  // The length the lyrics on screen were looked up against. The re-lookup
  // compares it with the length that is playing to see whether the master is
  // the right one.
  const lookupDurationRef = useRef(0);
  // Prevents race between initial lookup and re-lookup when duration arrives.
  const fetchInFlightRef = useRef(false);
  // The sync controls are deliberately hidden until asked for: the canvas stays
  // a clean column of text, and the automatic ratio keeps working either way.
  const [syncOpen, setSyncOpen] = useState(false);
  // Set while the user is scrolling the lyrics themselves. Auto-centring would
  // yank the column back to the sung line mid-read, so it holds off until the
  // scrolling stops and resumes on its own.
  const [userScrolling, setUserScrolling] = useState(false);
  const resumeScrollTimer = useRef(null);
  const popoverRef = useRef(null);
  // The clipping viewport, and the column of lines translated inside it.
  const canvasRef = useRef(null);
  const containerRef = useRef(null);

  useEffect(() => {
    if (!syncOpen) return undefined;

    const onMouseDown = (event) => {
      // The toggle owns its own open/close, which runs on click. Closing here
      // first would make that toggle immediately re-open it.
      if (event.target.closest?.('.lyrics-sync-toggle')) return;
      if (popoverRef.current?.contains(event.target)) return;
      setSyncOpen(false);
    };
    const onKeyDown = (event) => {
      if (event.key === 'Escape') setSyncOpen(false);
    };

    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [syncOpen]);

  // A popover left open across a track change would show another song's
  // calibrations, so it closes with the lyrics it belongs to.
  useEffect(() => setSyncOpen(false), [trackKey]);

  // Derived once per lyrics payload: measuring and splitting every word of every
  // line on each timeupdate would be wasted work, since only the line being sung
  // is ever drawn as words.
  const wordTimings = useMemo(
    () => lyrics.map((line, index) => deriveWords(line, lyrics[index + 1]?.time)),
    [lyrics]
  );

  // The stretch the lyrics need, and whether it is applied.
  //
  // Stretching is only right when the two recordings really are the same song
  // at a different speed. A length difference on its own says nothing about
  // speed: a music video with an intro is longer than the release without
  // changing tempo, and scaling by that difference drifts the lyrics further
  // off the voice with every line. So the correction waits for LRCLIB to say
  // it matched a slowed or sped-up version.
  //
  // A ratio this far out is not the same recording at another speed, it is
  // another recording. Stretching by a clamped value would be worse than not
  // stretching at all: the note about the mismatch says what is going on.
  const speedCorrection = useMemo(() => {
    if (!speedVariant || !lrclibDuration || !audioDuration) return { ratio: 1, applied: false };
    const ratio = lrclibDuration / audioDuration;
    if (!Number.isFinite(ratio)) return { ratio: 1, applied: false };
    if (Math.abs(ratio - 1) < AUTO_RATIO_THRESHOLD) return { ratio: 1, applied: false };
    if (ratio < SPEED_MIN || ratio > SPEED_MAX) return { ratio: 1, applied: false };
    return { ratio, applied: true };
  }, [speedVariant, lrclibDuration, audioDuration]);

  const autoRatio = speedCorrection.ratio;

  // Manual trims the automatic correction rather than replacing it, so the
  // displayed value is always what is actually applied.
  const timing = useMemo(
    () => ({ ratio: clamp(autoRatio * userRatio, SPEED_MIN, SPEED_MAX), offset }),
    [autoRatio, userRatio, offset]
  );

  // The recording the lyrics were timed against and the recording that is
  // playing are not the same take. The length says so, and nothing can line
  // them up: the lines sit behind the voice by roughly the difference for the
  // whole song, and only the manual correction moves them.
  const masterMismatch = useMemo(() => {
    if (!lrclibDuration || !audioDuration) return false;
    // A difference in speed is a difference the stretch already explains. One
    // it had to refuse is not explained by anything, so it is worth saying.
    if (speedCorrection.applied) return false;
    return Math.abs(lrclibDuration - audioDuration) > MASTER_MISMATCH_SECONDS;
  }, [lrclibDuration, audioDuration, speedCorrection]);

  // The timeupdate handler needs the current timing without re-subscribing on
  // every nudge.
  const timingRef = useRef(timing);
  useEffect(() => { timingRef.current = timing; }, [timing]);

  // A calibration belongs to one recording: carrying it to another track would
  // put its lyrics in the wrong place. Corrections are remembered per track, so
  // a song whose upload sits a fraction of a second away from the LRCLIB timing
  // only has to be nudged once.
  //
  // There is no guess in front of the stored correction: an assumed offset for
  // every YouTube upload moved the lyrics of the many videos with no intro
  // silence by as much as the assumption itself, and the user could not undo it
  // without first working out which way the control moved the text.
  useEffect(() => {
    const stored = readOffset(track);
    // If no manual correction exists, use the auto-detected offset from the
    // lyrics sheet (e.g., leading silence in the video).
    // Check for explicit zero vs no stored value: user may have reset to 0.
    const initial = stored !== 0 && stored !== null ? stored : (stored === 0 ? 0 : (entry.autoOffset || 0));
    setOffset(initial);
    setUserRatio(1);
    setLrclibDuration(0);
    setSpeedVariant(false);
    lookupDurationRef.current = 0;
  }, [trackKey]);

  // The real playing length only becomes known once the stream has metadata.
  useEffect(() => {
    const refresh = () => setAudioDuration(audioPlayer.getEffectiveDuration());
    const unsubscribe = audioPlayer.subscribe((event) => {
      if (event === 'loadedmetadata' || event === 'trackchange' || event === 'durationchange') refresh();
    });
    refresh();
    return unsubscribe;
  }, [trackKey]);

  // The length the resolver settled on, which is the length of the stream that
  // is really playing. The search result's length describes the video the
  // search found, and the two are not always the same recording.
  useEffect(() => {
    const read = () => {
      const current = audioPlayer.currentTrack;
      setPlayDuration(Number(current?.resolvedDuration) || 0);
    };
    const unsubscribe = audioPlayer.subscribe((event) => {
      if (event === 'trackchange' || event === 'resolved') read();
    });
    read();
    return unsubscribe;
  }, [trackKey]);

  useEffect(() => {
    if (!trackKey) return undefined;
    let cancelled = false;
    setActiveIndex(-1);
    setActiveWord(-1);
    // A column centred on the last song's last line would jump when the new
    // lyrics arrive, so the scroll starts again from the top.
    if (canvasRef.current) canvasRef.current.scrollTop = 0;

    // Lyrics already on the track win: no network round trip for the bundled
    // demo tracks, and no request when the user has them offline.
    if (embedded) {
      setEntry(lyricsEntry(trackKey, { lyrics: embedded, status: 'ready', source: 'track' }));
      setActiveIndex(findActiveIndex(embedded, audioPlayer.getCurrentTime(), timingRef.current));
      return () => { cancelled = true; };
    }

    // The lines of the previous song stay on screen until the new ones are
    // here, but a bag stamped for another song is never rendered: the title
    // and the lines under it have to agree.
    setEntry((previous) => (previous.key === trackKey ? previous : lyricsEntry(trackKey)));

    // The request targets whatever the player currently holds, which is the
    // same song either side of a stream resolution. `cancelled` drops the
    // answer to a track the user has already skipped past; it cannot abort the
    // round trip itself, since lyrics travel over IPC rather than fetch().
    fetchInFlightRef.current = true;
    const wanted = audioPlayer.currentTrack || track;
    const wantedDuration = Number(wanted?.resolvedDuration) || Number(wanted?.duration) || 0;
    lookupDurationRef.current = wantedDuration;
    fetchTrackLyrics(wanted).then((result) => {
      if (cancelled) return;
      setLrclibDuration(Number(result.lrclibDuration) || 0);
      setSpeedVariant(Boolean(result.speedVariant));
      setEntry(lyricsFromResult(trackKey, result));
    }).finally(() => {
      fetchInFlightRef.current = false;
    });

    return () => { cancelled = true; };
  }, [trackKey, embedded]);

  /**
   * The lyrics were looked up against the length of the video the search
   * found. The resolver may have settled on a different upload, and then the
   * master that was picked belongs to another recording - the lines sit a
   * constant way behind the voice for the whole song.
   *
   * The lookup is repeated against the length that is really playing, and the
   * answer is only taken when its master is the closer one. The lines stay on
   * screen while it runs: they are the right words even when they are the
   * wrong take, and swapping them out mid-song would be worse than being a
   * little late.
   */
  useEffect(() => {
    if (!trackKey || !playDuration) return undefined;

    const used = lookupDurationRef.current;
    // A lookup that ran without a length chose its master blind, and the
    // length that is playing now is what makes that checkable.
    if (!shouldRecheck(used, playDuration)) return undefined;
    // Wait for initial fetch to complete to avoid race condition.
    if (fetchInFlightRef.current) return undefined;

    let cancelled = false;
    const wanted = audioPlayer.currentTrack || track;
    fetchTrackLyrics(wanted).then((result) => {
      if (cancelled) return;

      const next = lyricsFromResult(trackKey, result);
      // A lookup that ran without a length chose its sheet blind, and the
      // length that is playing now says which sheet belongs to this
      // recording. When there is no such sheet, the one on screen belongs to
      // another song and has to go: the words of another song are worse than
      // no words, because they look right and are not.
      if (!used && next.status === 'empty') {
        setLrclibDuration(0);
        setSpeedVariant(false);
        setEntry(next);
        lookupDurationRef.current = playDuration;
        return;
      }
      // Otherwise a result with no lines is not an improvement over the lines
      // on screen: it would take the words away to put nothing in their place.
      if (next.status !== 'ready') return;

      const found = Number(result.lrclibDuration) || 0;
      // A master that is no closer to the playing length than the one on
      // screen is not an improvement, whatever else it is.
      if (found && Math.abs(found - playDuration) >= Math.abs(used - playDuration) - 0.5) return;

      setLrclibDuration(found);
      setSpeedVariant(Boolean(result.speedVariant));
      setEntry(next);
      lookupDurationRef.current = playDuration;
    });

    return () => { cancelled = true; };
  }, [playDuration, trackKey]);

  // The highlight follows the audio clock every animation frame while the track
  // plays. `timeupdate` only arrives about four times a second, which left the
  // sung line up to a quarter second behind the voice.
  useEffect(() => {
    if (lyrics.length === 0) return undefined;

    let frame = 0;

    const syncToPlayhead = () => {
      const now = toLyricsTime(audioPlayer.getCurrentTime(), timingRef.current);
      const nextIndex = findActiveIndex(lyrics, now);
      // Read from the index just computed rather than from state, which may
      // still be the previous line at this point in the same tick.
      const nextWord = nextIndex >= 0 ? findActiveWord(wordTimings[nextIndex], now) : -1;
      setActiveIndex((previous) => (nextIndex === previous ? previous : nextIndex));
      setActiveWord((previous) => (nextWord === previous ? previous : nextWord));
    };

    const follow = () => {
      cancelAnimationFrame(frame);
      const tick = () => {
        syncToPlayhead();
        frame = requestAnimationFrame(tick);
      };
      frame = requestAnimationFrame(tick);
    };

    const stop = () => {
      cancelAnimationFrame(frame);
      frame = 0;
      syncToPlayhead();
    };

    const unsubscribe = audioPlayer.subscribe((event) => {
      if (event === 'play') follow();
      else if (event === 'pause') stop();
      else if (event === 'seek' || event === 'trackchange') {
        syncToPlayhead();
        if (audioPlayer.isPlaying) follow();
      }
    });

    syncToPlayhead();
    if (audioPlayer.isPlaying) follow();

    return () => {
      cancelAnimationFrame(frame);
      unsubscribe();
    };
  }, [lyrics, wordTimings]);

  // A nudge to the offset or the speed must move the highlight at once, not on
  // the next tick.
  useEffect(() => {
    if (lyrics.length === 0) return;
    const now = toLyricsTime(audioPlayer.getCurrentTime(), timingRef.current);
    const nextIndex = findActiveIndex(lyrics, now);
    setActiveIndex(nextIndex);
    setActiveWord(nextIndex >= 0 ? findActiveWord(wordTimings[nextIndex], now) : -1);
  }, [timing, lyrics, wordTimings]);

  /**
   * Keeps the sung line in the middle of the viewport.
   *
   * The canvas is a real scroll container, so the wheel and a touch drag move
   * the lyrics the way the user expects; auto-centring only nudges `scrollTop`.
   * The correction is measured from where the line sits right now, so it
   * converges from any position - including one the user scrolled to - and the
   * browser clamps it at both ends on its own.
   */
  const centreActiveLine = useCallback(() => {
    const canvas = canvasRef.current;
    const column = containerRef.current;
    if (!canvas || !column) return;
    if (userScrolling) return;

    const activeElement = column.querySelector('.lyric-line.active');
    if (!activeElement) return;

    const canvasBox = canvas.getBoundingClientRect();
    const lineBox = activeElement.getBoundingClientRect();
    // How far below the middle of the canvas the line currently sits.
    const drift = (lineBox.top + lineBox.height / 2) - (canvasBox.top + canvasBox.height / 2);
    if (Math.abs(drift) < 1) return;

    canvas.scrollTo({ top: canvas.scrollTop + drift, behavior: 'smooth' });
  }, [userScrolling]);

  // Every scroll gesture restarts the pause, so the column is released exactly
  // 4s after the last wheel tick rather than 4s after the first.
  const markManualScroll = useCallback(() => {
    setUserScrolling(true);
    clearTimeout(resumeScrollTimer.current);
    resumeScrollTimer.current = setTimeout(() => setUserScrolling(false), MANUAL_SCROLL_PAUSE_MS);
  }, []);

  useEffect(() => () => clearTimeout(resumeScrollTimer.current), []);

  // userScrolling is a dep so releasing the pause recentres immediately, rather
  // than waiting for the next line change.
  useEffect(() => {
    if (activeIndex < 0) return;
    centreActiveLine();
  }, [activeIndex, userScrolling, centreActiveLine]);

  // Resizing or a font change moves every line, so the centring has to be redone
  // from the top rather than nudged from wherever it happened to be.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof ResizeObserver === 'undefined') return undefined;

    const observer = new ResizeObserver(() => {
      canvas.scrollTop = 0;
      centreActiveLine();
    });
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [centreActiveLine]);

  const applyOffset = useCallback((value) => {
    const next = Math.round(clamp(Number(value) || 0, -OFFSET_MAX_SECONDS, OFFSET_MAX_SECONDS) * 100) / 100;
    setOffset(next);
    storeOffset(track, next);
  }, [track]);

  const resetOffset = useCallback(() => applyOffset(0), [applyOffset]);

  const setSpeed = useCallback((value) => {
    const next = Number(value);
    if (Number.isFinite(next)) setUserRatio(clamp(next, SPEED_MIN, SPEED_MAX));
  }, []);

  const nudgeSpeed = useCallback((delta) => {
    setUserRatio((current) => clamp(Math.round((current + delta) * 100) / 100, SPEED_MIN, SPEED_MAX));
  }, []);

  const resetSpeed = useCallback(() => setUserRatio(1), []);

  // Seeking has to invert the timing, or tapping a line would land away from
  // the line that was tapped: solve `t * ratio - offset = lineTime` for t.
  const handleLineClick = useCallback((time) => {
    // Read through the same defaults the highlight uses, so tapping a line can
    // never divide by an absent ratio or seek to NaN.
    const target = toAudioTime(time, timingRef.current);
    audioPlayer.seek(Number.isFinite(target) ? target : 0);
  }, []);

  const message = (text) => (
    <div className="lyrics-view-empty">
      {text}
      {source && source !== 'track' && <span className="lyrics-source">Source: LRCLIB</span>}
    </div>
  );

  // One source for both the background and the card, so the two can never show
  // different pictures: the background is this cover, softened.
  const coverUrl = coverOf(track);

  const hasTimedLines = status === 'ready' && !plain && lyrics.length > 0;

  return (
    <div className="glass-strong animate-fadeIn lyrics-view">
      {/* Blurred album art backdrop, clipped by the card's own border */}
      <div className="lyrics-blur" aria-hidden="true">
        {coverUrl && <img key={coverUrl} src={coverUrl} alt="" className="lyrics-blur-img" />}
        <div className="lyrics-blur-tint" />
      </div>

      <div className="lyrics-view-header">
        <div className="lyrics-view-actions">
          {hasTimedLines && (
            <div className="lyrics-sync">
              {source && source !== 'track' && (
                <span className="lyrics-source lyrics-sync-badge">
                  {match === 'remix' ? 'Synced lyrics (Remix Match)' : 'Synced lyrics · LRCLIB'}
                </span>
              )}
              <div className="lyrics-sync-toolbar">
                <>
                  <span className="lyrics-offset-display" aria-live="polite">
                    Sync: {offset > 0 ? `+${offset}` : offset}s
                  </span>
                  <button
                    className="lyrics-offset-btn-quick"
                    onClick={() => applyOffset(offset - 0.5)}
                    aria-label="Shift lyrics 0.5s earlier"
                    title="Lyrics earlier (-0.5s)"
                  >
                    &minus;0.5s
                  </button>
                  <button
                    className="lyrics-offset-btn-quick"
                    onClick={() => applyOffset(offset + 0.5)}
                    aria-label="Shift lyrics 0.5s later"
                    title="Lyrics later (+0.5s)"
                  >
                    +0.5s
                  </button>
                </>
                <button
                  className="lyrics-sync-toggle"
                  onClick={() => setSyncOpen((open) => !open)}
                  aria-label="Lyrics sync settings"
                  aria-expanded={syncOpen}
                  title="Sync settings"
                >
                  <SlidersHorizontal size={15} />
                </button>
              </div>

              {masterMismatch && (
                <span
                  className="lyrics-master-note"
                  title="These lyrics are timed for a different recording of this song, so they sit behind the voice. Nudge them with the Sync buttons."
                >
                  Timed for a different take — use Sync to line it up
                </span>
              )}

              {syncOpen && (
                <div className="lyrics-popover" ref={popoverRef} role="dialog" aria-label="Lyrics sync settings">
                  <div className="lyrics-popover-row">
                    <span className="lyrics-popover-label" id="lyrics-speed-label">Speed</span>
                    <input
                      type="range"
                      min={SPEED_MIN}
                      max={SPEED_MAX}
                      step={SPEED_STEP}
                      value={timing.ratio}
                      onChange={(event) => {
                        setSpeed(Number(event.target.value) / (autoRatio || 1));
                      }}
                      aria-labelledby="lyrics-speed-label"
                    />
                    <span className="lyrics-offset-value" aria-live="polite">{formatSpeed(timing.ratio)}</span>
                    {autoRatio !== 1 && (
                      <button className="lyrics-offset-btn" onClick={resetSpeed} title={`Restore the automatic ${formatSpeed(autoRatio)} correction`}>
                        Auto
                      </button>
                    )}
                    <button
                      className="lyrics-offset-btn"
                      onClick={() => nudgeSpeed(-0.05)}
                      disabled={timing.ratio <= SPEED_MIN + 1e-9}
                      aria-label="Stretch lyrics by five percent"
                    >
                      &minus;
                    </button>
                    <button
                      className="lyrics-offset-btn"
                      onClick={() => nudgeSpeed(0.05)}
                      disabled={timing.ratio >= SPEED_MAX - 1e-9}
                      aria-label="Compress lyrics by five percent"
                    >
                      +
                    </button>
                  </div>

                  <div className="lyrics-popover-row">
                    <span className="lyrics-popover-label" id="lyrics-offset-label">Offset</span>
                    <input
                      type="range"
                      min={-OFFSET_MAX_SECONDS}
                      max={OFFSET_MAX_SECONDS}
                      step={OFFSET_STEP_SECONDS}
                      value={offset}
                      onChange={(event) => applyOffset(Number(event.target.value))}
                      aria-labelledby="lyrics-offset-label"
                      title="Positive values show the lyrics later"
                    />
                    <button
                      className="lyrics-offset-btn"
                      onClick={resetOffset}
                      disabled={offset === 0}
                      title="Back to the timings LRCLIB provided"
                      aria-label="Reset the lyrics offset"
                    >
                      Reset
                    </button>
                    <span className="lyrics-offset-value" aria-live="polite">{formatOffset(offset)}</span>
                  </div>
                </div>
              )}
            </div>
          )}

          <button
            className="lyrics-close"
            onClick={onClose}
            aria-label="Close lyrics"
            title="Close lyrics"
          >
            <ChevronDown size={22} />
          </button>
        </div>
      </div>

      <div className="lyrics-view-stage">
        {/* Left: what is playing. */}
        <section className="lyrics-view-player">
          {coverUrl
            ? <img src={coverUrl} alt="" className="lyrics-view-artwork" />
            : <div className="lyrics-view-artwork cover-placeholder"><Music size={72} color="var(--text-muted)" /></div>}

          <h2 className="lyrics-view-title">{track?.title || 'Nothing playing'}</h2>
          <p className="lyrics-view-artist">{track?.artist || ''}</p>
        </section>

        {/* Right: the lyrics. */}
        <div
          ref={canvasRef}
          className="lyrics-view-canvas"
          onWheel={markManualScroll}
          onTouchMove={markManualScroll}
        >
          <div ref={containerRef} className="lyrics-view-lines">
            {!track && message('Play a track to see its lyrics.')}

            {track && status === 'loading' && <div className="lyrics-view-empty">Looking for lyrics...</div>}

            {track && status === 'empty' && message(LYRICS_FAILURE_MESSAGES[reason] || 'No synchronized lyrics available for this track')}

            {track && status === 'instrumental' && message('This track is instrumental.')}

            {track && status === 'error' && message(LYRICS_FAILURE_MESSAGES[reason] || 'Could not load lyrics.')}

            {track && status === 'ready' && plain && <pre className="lyrics-plain">{plain}</pre>}

            {track && hasTimedLines && lyrics.map((lyric, index) => {
              const isActive = index === activeIndex;
              const words = isActive ? wordTimings[index] : null;
              return (
                <div
                  key={index}
                  className={`lyric-line ${isActive ? 'active' : 'upcoming'}`}
                  onClick={() => handleLineClick(lyric.time)}
                >
                  {words && words.length > 0
                    ? (
                      <span className="lyric-words">
                        {words.map((word, wordIndex) => (
                          <span
                            key={`${word.text}-${wordIndex}`}
                            className={`lyric-word${wordIndex === activeWord ? ' is-current' : ''}`}
                            style={{ opacity: wordHeat(wordIndex, activeWord) }}
                          >
                            {word.text}
                          </span>
                        ))}
                      </span>
                    )
                    : (lyric.text || '♪')}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
