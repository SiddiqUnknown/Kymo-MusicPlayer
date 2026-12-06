import React, { useEffect, useRef, useState } from 'react';
import { audioPlayer } from '../services/audioPlayer';
import { accentFromSeed, extractAccent } from '../services/coverAccent';
import { coverOf } from '../services/coverLookup';
import { IDLE_ACCENT, createCoverSlots, nextCoverSlots } from '../services/ambientLayers';

const COVER_CANVAS_SIZE = 160;
const COVER_BLUR_PAD = 24;

const accentVars = (accent) => ({
  '--ambient-accent': accent.hex,
  '--ambient-accent-soft': accent.soft,
  '--ambient-accent-glow': accent.glow
});

function AmbientCoverCanvas({ url, shown }) {
  const canvasRef = useRef(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;

    if (!url) {
      ctx.clearRect(0, 0, COVER_CANVAS_SIZE, COVER_CANVAS_SIZE);
      return undefined;
    }

    let cancelled = false;
    const image = new Image();
    image.decoding = 'async';

    const cleanUp = () => {
      image.onload = null;
      image.onerror = null;
      image.src = '';
    };

    image.onload = () => {
      if (cancelled) {
        cleanUp();
        return;
      }
      ctx.clearRect(0, 0, COVER_CANVAS_SIZE, COVER_CANVAS_SIZE);
      ctx.filter = 'blur(10px) brightness(0.5) saturate(1.4)';
      ctx.drawImage(
        image,
        -COVER_BLUR_PAD,
        -COVER_BLUR_PAD,
        COVER_CANVAS_SIZE + COVER_BLUR_PAD * 2,
        COVER_CANVAS_SIZE + COVER_BLUR_PAD * 2
      );
      cleanUp();
    };

    image.onerror = cleanUp;
    image.src = url;

    return () => {
      cancelled = true;
      cleanUp();
    };
  }, [url]);

  return (
    <canvas
      ref={canvasRef}
      width={COVER_CANVAS_SIZE}
      height={COVER_CANVAS_SIZE}
      className="ambient-layer ambient-cover"
      data-shown={shown || undefined}
    />
  );
}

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
      else if (event === 'restore') applyFor(payload?.currentTrack ?? audioPlayer.currentTrack);
    });

    if (audioPlayer.currentTrack) applyFor(audioPlayer.currentTrack);

    return unsubscribe;
  }, []);

  // After the 0.8s cover cross-fade finishes, release the inactive slot's URL
  // so the browser can garbage-collect the previous cover bitmap from memory.
  useEffect(() => {
    const hasInactiveWithUrl = slots.some((s) => !s.shown && s.url !== null);
    if (!hasInactiveWithUrl) return undefined;

    const timer = setTimeout(() => {
      setSlots((previous) =>
        previous.map((slot) => (slot.shown ? slot : { url: null, shown: false }))
      );
    }, 850);

    return () => clearTimeout(timer);
  }, [slots]);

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
        <AmbientCoverCanvas key={index} url={slot.url} shown={slot.shown} />
      ))}
      <div className="ambient-layer ambient-bloom" />
      <div className="ambient-layer ambient-vignette" />
    </div>
  );
}
