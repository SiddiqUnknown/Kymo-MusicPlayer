import React from 'react';

/**
 * SiddTify waveform mark: continuous rounded white soundwave inside a dark
 * squircle, matching the application launcher icon.
 */
export default function PlayPulseLogo({ size = 32 }) {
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
      <rect width="100" height="100" rx="24" fill="#0b0b0b" />
      <path
        d="M 20 53 V 43 A 7 7 0 0 1 34 43 V 59 A 7 7 0 0 0 48 59 V 30 A 7 7 0 0 1 62 30 V 70 A 7 7 0 0 0 76 70 V 45 A 6 6 0 0 1 88 45 V 51"
        transform="translate(-4 0)"
        stroke="#ffffff"
        strokeWidth="6.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
