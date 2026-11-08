// How the ambient backdrop's cover layers swap between tracks.
//
// Two slots exist because `background-image` is not an animatable property -
// there is no way to interpolate from one artwork to another. Fading artwork A
// out while artwork B fades in over it is the only way to get a real blend, and
// that needs somewhere for the outgoing image to still be visible while the
// incoming one appears.

// Idle ambience: deep slate with a teal bloom, so a resting window still reads
// as designed rather than as whatever the desktop shows through.
export const IDLE_ACCENT = {
  hex: '#2dd4bf',
  soft: 'rgba(45, 212, 191, 0.18)',
  glow: 'rgba(45, 212, 191, 0.34)'
};

export const createCoverSlots = () => [{ url: null, shown: false }, { url: null, shown: false }];

/**
 * Returns the slot layout for the next cover. Pure: the target slot is derived
 * from which one is currently visible rather than tracked in a ref, so a replay
 * or a repeated event cannot desynchronise the two slots.
 *
 * @param {{url: string|null, shown: boolean}[]} previous
 * @param {string|null} url - cover to show, or null to show nothing.
 */
export function nextCoverSlots(previous, url) {
  if (!url) {
    return previous.every(slot => !slot.shown) ? previous : previous.map(slot => ({ ...slot, shown: false }));
  }

  // Target the slot that is not on screen, so the outgoing artwork stays
  // underneath for the length of the fade.
  const visible = previous.findIndex(slot => slot.shown);
  // Already showing this cover: leave the layout alone.
  if (visible !== -1 && previous[visible].url === url) return previous;

  const target = visible === -1 ? 0 : 1 - visible;
  return previous.map((slot, index) => (index === target ? { url, shown: true } : { ...slot, shown: false }));
}