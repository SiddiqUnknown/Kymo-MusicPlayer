// Derives the ambient accent colour for a playing track.
//
// Two paths, in order of trust:
//   1. accentFromPixels  - the dominant colour actually painted by the cover.
//   2. accentFromSeed    - a stable colour derived from the track identity,
//                          used until pixels arrive and whenever the cover
//                          host refuses a cross-origin read (a tainted canvas).
//
// Both return the same shape so callers never branch on the source.

// Side of the square the cover is downsampled to before analysis. Small on
// purpose: one decode plus a 12x12 draw is cheap enough to run per track
// change, and the browser has the image cached from the artwork already on
// screen.
const SAMPLE_SIZE = 12;
const HUE_BUCKETS = 12;
// Ignore near-black and near-white pixels: they say nothing about the artwork's
// identity and would dominate a cover with a dark or blown-out background.
const MIN_LUMA = 0.06;
const MAX_LUMA = 0.96;
// Greys carry no hue signal, so they are not allowed to win a bucket.
const MIN_CHROMA = 0.1;

const CACHE_LIMIT = 24;
const cache = new Map();
const pending = new Map();

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function hueOf(r, g, b) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  if (delta === 0) return 0;
  let hue;
  if (max === r) hue = ((g - b) / delta) % 6;
  else if (max === g) hue = (b - r) / delta + 2;
  else hue = (r - g) / delta + 4;
  return Math.round(((hue * 60) + 360) % 360);
}

function hexPair(r, g, b) {
  return [r, g, b].map(value => clamp(Math.round(value), 0, 255).toString(16).padStart(2, '0')).join('');
}

function makeAccent(r, g, b, source) {
  const rgb = [clamp(Math.round(r), 0, 255), clamp(Math.round(g), 0, 255), clamp(Math.round(b), 0, 255)];
  return {
    rgb,
    hex: `#${hexPair(...rgb)}`,
    // Pre-mixed so the stylesheet never has to blend in a colour space it
    // cannot trust support for.
    soft: `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, 0.22)`,
    glow: `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, 0.42)`,
    source
  };
}

/**
 * Picks the dominant hue family from sampled pixels.
 * @param {number[][]} pixels - [r, g, b, a] tuples.
 * @returns {object|null} accent, or null when nothing colourful was sampled.
 */
export function accentFromPixels(pixels) {
  if (!Array.isArray(pixels) || pixels.length === 0) return null;

  const buckets = new Map();

  for (const pixel of pixels) {
    if (!pixel) continue;
    const [r, g, b, a = 255] = pixel;
    if (a < 128) continue;

    const max = Math.max(r, g, b) / 255;
    const min = Math.min(r, g, b) / 255;
    const luma = (max + min) / 2;
    const chroma = max - min;
    if (luma < MIN_LUMA || luma > MAX_LUMA || chroma < MIN_CHROMA) continue;

    // Favour saturated mid-luminance pixels: a vivid accent over a muddy one.
    const score = chroma * (1 - Math.abs(luma - 0.55));

    const key = Math.floor(hueOf(r, g, b) / (360 / HUE_BUCKETS)) % HUE_BUCKETS;
    const bucket = buckets.get(key) || { score: 0, r: 0, g: 0, b: 0 };
    bucket.score += score;
    bucket.r += r * score;
    bucket.g += g * score;
    bucket.b += b * score;
    buckets.set(key, bucket);
  }

  let winner = null;
  for (const bucket of buckets.values()) {
    if (!winner || bucket.score > winner.score) winner = bucket;
  }
  if (!winner || winner.score <= 0) return null;

  return makeAccent(
    winner.r / winner.score,
    winner.g / winner.score,
    winner.b / winner.score,
    'cover'
  );
}

/**
 * A stable fallback colour for a track, so the room still changes with the
 * music while the real pixels are being sampled.
 */
export function accentFromSeed(seed) {
  const text = String(seed || '');
  let hash = 2166136261;
  for (let index = 0; index < text.length; index++) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 16777619);
  }
  const hue = (hash >>> 0) % 360;
  const r = 128 + 90 * Math.cos((hue * Math.PI) / 180);
  const g = 128 + 90 * Math.cos(((hue - 120) * Math.PI) / 180);
  const b = 128 + 90 * Math.cos(((hue - 240) * Math.PI) / 180);
  return makeAccent(r, g, b, 'seed');
}

let sampleCanvas = null;

function readPixels(image) {
  const width = image.naturalWidth || image.width;
  const height = image.naturalHeight || image.height;
  if (!width || !height) return null;
  if (typeof document === 'undefined') return null;

  if (!sampleCanvas) {
    sampleCanvas = document.createElement('canvas');
    sampleCanvas.width = SAMPLE_SIZE;
    sampleCanvas.height = SAMPLE_SIZE;
  }
  const context = sampleCanvas.getContext('2d', { willReadFrequently: true });
  if (!context) return null;

  try {
    context.clearRect(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
    context.drawImage(image, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
    const { data } = context.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
    const pixels = [];
    for (let index = 0; index < data.length; index += 4) {
      pixels.push([data[index], data[index + 1], data[index + 2], data[index + 3]]);
    }
    return accentFromPixels(pixels);
  } catch {
    // Tainted canvas: the cover host sent no CORS headers. The artwork still
    // renders in the UI, we simply cannot read it. Settings crossOrigin here
    // would make hosts without CORS headers refuse the image entirely.
    return null;
  }
}

/**
 * Samples the cover's dominant colour. Resolves to null when the image cannot
 * be read, so callers can keep whatever they already had.
 */
export function extractAccent(imageUrl) {
  const url = String(imageUrl || '').trim();
  if (!url || typeof document === 'undefined') return Promise.resolve(null);

  const cached = cache.get(url);
  if (cached) return Promise.resolve(cached);

  const inFlight = pending.get(url);
  if (inFlight) return inFlight;

  const request = new Promise((resolve) => {
    const image = new Image();
    image.decoding = 'async';
    const cleanUp = () => {
      image.onload = null;
      image.onerror = null;
      image.src = '';
    };
    image.onload = () => {
      const accent = readPixels(image);
      if (accent) {
        cache.delete(url);
        cache.set(url, accent);
        while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
      }
      cleanUp();
      resolve(accent);
    };
    image.onerror = () => {
      cleanUp();
      resolve(null);
    };
    image.src = url;
  }).finally(() => pending.delete(url));

  pending.set(url, request);
  return request;
}