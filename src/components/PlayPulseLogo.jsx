import React, { memo, useEffect, useState } from 'react';
import { audioPlayer } from '../services/audioPlayer';

const WAVE_PATH =
  'M 20 53 V 43 A 7 7 0 0 1 34 43 V 59 A 7 7 0 0 0 48 59 V 30 A 7 7 0 0 1 62 30 V 70 A 7 7 0 0 0 76 70 V 45 A 6 6 0 0 1 88 45 V 51';

function readPlaybackPhase() {
  if (audioPlayer.isPlaying) return 'playing';
  if (audioPlayer.isResolving) return 'resolving';
  return 'idle';
}

/**
 * Kymo waveform mark: continuous rounded white soundwave inside a dark
 * squircle, matching the application launcher icon.
 *
 * Modes:
 * - "live" (default): subscribes locally to audioPlayer for playback-synced
 *   wave flow (idle / playing / resolving) without re-rendering parents.
 * - "intro": GPU-composited left-to-right cover-veil reveal (zero per-frame
 *   SVG stroke-dashoffset repainting on Android WebView).
 * - "static": renders the still waveform mark.
 */
function PlayPulseLogo({ size = 32, mode = 'live', animate = true, className = '' }) {
  const [livePhase, setLivePhase] = useState(() => (mode === 'live' ? readPlaybackPhase() : 'idle'));

  useEffect(() => {
    if (mode !== 'live') return undefined;
    setLivePhase(readPlaybackPhase());

    return audioPlayer.subscribe((event) => {
      switch (event) {
        case 'play':
          setLivePhase('playing');
          break;
        case 'resolving':
          setLivePhase('resolving');
          break;
        case 'pause':
        case 'trackchange':
        case 'resolved':
        case 'restore':
        case 'unplayable':
        case 'loadfailed':
        case 'queueexhausted':
          setLivePhase(readPlaybackPhase());
          break;
        default:
          break;
      }
    });
  }, [mode]);

  if (mode === 'intro') {
    return (
      <div
        className={`kymo-intro-logo-wrap${animate ? ' is-active' : ''}${className ? ` ${className}` : ''}`}
        style={{ width: size, height: size }}
        aria-hidden="true"
      >
        <svg
          width={size}
          height={size}
          viewBox="0 0 100 100"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className="kymo-logo is-intro"
          data-state="intro"
          aria-hidden="true"
          focusable="false"
        >
          <rect width="100" height="100" rx="24" fill="#0b0b0b" />
          <g transform="translate(-4 0)">
            <path
              className="kymo-logo-path-base"
              d={WAVE_PATH}
              pathLength="100"
              stroke="#ffffff"
              strokeWidth="6.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </g>
        </svg>
        <span className="kymo-intro-veil" aria-hidden="true" />
      </div>
    );
  }

  const visualState = mode === 'live' ? livePhase : mode;
  const showFlow = visualState === 'playing' || visualState === 'resolving';

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 100 100"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={`kymo-logo is-${visualState}${className ? ` ${className}` : ''}`}
      data-state={visualState}
      aria-hidden="true"
      focusable="false"
    >
      <rect width="100" height="100" rx="24" fill="#0b0b0b" />
      <rect
        className="kymo-logo-ring"
        x="1.5"
        y="1.5"
        width="97"
        height="97"
        rx="22.5"
        fill="none"
        strokeWidth="2.5"
      />
      <g transform="translate(-4 0)">
        <g className="kymo-logo-wave">
          <path
            className="kymo-logo-path-base"
            d={WAVE_PATH}
            pathLength="100"
            stroke="#ffffff"
            strokeWidth="6.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          {showFlow && (
            <path
              className="kymo-logo-path-flow"
              d={WAVE_PATH}
              pathLength="100"
              stroke="#ffffff"
              strokeWidth="6.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          )}
        </g>
      </g>
    </svg>
  );
}

export default memo(PlayPulseLogo);
