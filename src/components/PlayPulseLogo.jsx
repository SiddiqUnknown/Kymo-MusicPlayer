import React, { useId } from 'react';

/**
 * Play & Pulse mark: a hollow play triangle whose apex runs into a four-bar
 * equalizer, drawn as a single stroked path.
 *
 * The 100-unit viewBox leaves ~12% padding on every side. On the tighter grid
 * this replaced, the outermost bar cap sat only 3.75 units from the edge and
 * the sidebar's 1.1x hover scale pushed the mark against its bounds.
 *
 * `size` drives the rendered box, the way the previous version did, rather than
 * a utility class: this project styles with plain CSS, so there is no `w-8 h-8`
 * here. The gradient id is generated per instance because SVG gradient ids share
 * one document-wide namespace - a fixed id would emit duplicate ids the moment
 * the mark is rendered twice.
 */
export default function PlayPulseLogo({ size = 32 }) {
  const gradientId = `playPulseGrad-${useId().replace(/:/g, '')}`;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 100 100"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id={gradientId} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#10b981" />
          <stop offset="100%" stopColor="#0ea5e9" />
        </linearGradient>
      </defs>

      {/* Play triangle, connecting bridge, and equalizer bars */}
      <path
        d="M 16 28 L 40 50 L 16 72 Z M 40 50 H 50 M 56 36 V 64 M 66 22 V 78 M 76 32 V 68 M 86 42 V 58"
        stroke={`url(#${gradientId})`}
        strokeWidth="7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}