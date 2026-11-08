import { useCallback, useEffect, useState } from 'react';

// Both the search results and the open playlist offer the same add-to-playlist
// affordance, so the open/close state and the anchor capture live here instead
// of being written twice.
//
// resetKey is whatever identifies the list the menu is anchored in: when it
// changes the menu is dismissed, because the rows it points at are gone.
export function useAddToPlaylistMenu(resetKey) {
  const [menu, setMenu] = useState(null);

  const toggleMenu = useCallback((track, anchor) => {
    setMenu((previous) => (previous?.trackId === track.id ? null : { trackId: track.id, track, anchor }));
  }, []);

  const closeMenu = useCallback(() => setMenu(null), []);

  useEffect(() => {
    setMenu(null);
  }, [resetKey]);

  return { menu, toggleMenu, closeMenu };
}