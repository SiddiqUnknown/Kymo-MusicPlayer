import React, { useEffect, useRef, useState } from 'react';
import { audioPlayer } from '../services/audioPlayer';
import { accentFromSeed, extractAccent } from '../services/coverAccent';
import { coverOf } from '../services/coverLookup';
import { IDLE_ACCENT, createCoverSlots, nextCoverSlots } from '../services/ambientLayers';

const accentVars = (accent) => ({
  '--ambient-accent': accent.hex,
  '--ambient-accent-soft': accent.soft,
  '--ambient-accent-glow': accent.glow
});

// Single owner of ambient theming. The cover layers and the CSS variables are
// produced together here so they can never drift apart.
export default function AmbientBackground() {
  const [accent, setAccent] = useState(IDLE_ACCENT);
  const [hasTrack, setHasTrack] = useState(false);
  const [slots, setSlots] = useState(createCoverSlots);
  // Guards against a slow colour sample landing after the user skipped on.
  const currentTrackRef = useRef(null);

  useEffect(() => {
    const applyFor = (track) => {
      const id = track?.id ?? null;
      currentTrackRef.current = id;
      const url = coverOf(track);

      setHasTrack(Boolean(track));
      setAccent(track ? accentFromSeed(`${id || ''}|${track.title || ''}|${track.artist || ''}`) : IDLE_ACCENT);
      setSlots((previous) => nextCoverSlots(previous, url));

      if (url) {
        console.log('Current Ambient Cover URL:', url);
        extractAccent(url).then((sampled) => {
          // A background-image that 404s is silent: no error, no layer, just
          // Cosmic. This is the one line that makes that visible.
          if (!sampled) console.warn('[Ambient] Cover could not be read, backdrop stays Cosmic:', url);
          if (!sampled || currentTrackRef.current !== id) return;
          setAccent(sampled);
        });
      } else {
        console.log('Current Ambient Cover URL:', null);
      }
    };

    const unsubscribe = audioPlayer.subscribe((event, payload) => {
      if (event === 'trackchange') applyFor(payload);
    });

    if (audioPlayer.currentTrack) applyFor(audioPlayer.currentTrack);

    return unsubscribe;
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    for (const [name, value] of Object.entries(accentVars(accent))) {
      root.style.setProperty(name, value);
    }
    return () => {
      for (const name of Object.keys(accentVars(IDLE_ACCENT))) root.style.removeProperty(name);
    };
  }, [accent]);

  return (
    <div className="ambient" data-playing={hasTrack ? 'true' : undefined}>
      <div className="ambient-layer ambient-base" />
      {slots.map((slot, index) => (
        <div
          key={index}
          className="ambient-layer ambient-cover"
          data-shown={slot.shown || undefined}
          style={slot.url ? { backgroundImage: `url(${slot.url})` } : undefined}
        />
      ))}
      <div className="ambient-layer ambient-bloom" />
      <div className="ambient-layer ambient-vignette" />
    </div>
  );
}