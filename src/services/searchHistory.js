// Search history: the queries a person actually ran, newest first.
//
// Kept out of React on purpose. App owns when a search counts, this owns what
// the list looks like and where it lives, so neither has to know about the
// other. Nothing here throws - localStorage is unavailable in a plain browser,
// disabled by a privacy setting, or can hold anything at all, and a history is
// never worth taking the app down for.
//
// Size is not a concern: 12 entries of a normal query is a few hundred bytes
// against a ~5 MB origin quota. The per-entry cap exists for the other
// extreme - someone pasting a wall of text into the box - not for the average.

const STORAGE_KEY = 'siddtify.searchHistory';
const MAX_ENTRIES = 12;
// Long enough for any real query, short enough that one paste cannot dominate.
const MAX_ENTRY_LENGTH = 120;

// window.localStorage throws SecurityError outright in some privacy modes, so
// even reading it has to be inside the try.
const store = () => window.localStorage;

function normalize(entry) {
  if (typeof entry !== 'string') return null;
  const trimmed = entry.trim().slice(0, MAX_ENTRY_LENGTH);
  return trimmed || null;
}

/** The stored queries, newest first. Empty on any kind of failure. */
export function readSearchHistory() {
  try {
    const raw = store()?.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map(normalize).filter(Boolean).slice(0, MAX_ENTRIES);
  } catch {
    return [];
  }
}

function writeSearchHistory(entries) {
  const capped = entries.slice(0, MAX_ENTRIES);
  try {
    store()?.setItem(STORAGE_KEY, JSON.stringify(capped));
  } catch {
    // Quota exceeded, or storage disabled mid-session. The in-memory list is
    // still correct for this run; only the next launch loses it.
  }
  return capped;
}

/**
 * Moves a query to the front, returning the new list.
 *
 * Case-insensitive so "Widows" and "widows" are one entry - retyping a search
 * with different capitalisation is the same search, and two rows saying it
 * looks like the app is broken.
 */
export function rememberSearch(query) {
  const value = normalize(query);
  if (!value) return readSearchHistory();

  const previous = readSearchHistory();
  const rest = previous.filter((entry) => entry.toLowerCase() !== value.toLowerCase());
  return writeSearchHistory([value, ...rest]);
}

export function clearSearchHistory() {
  try {
    store()?.removeItem(STORAGE_KEY);
  } catch {
    // Nothing to do: without storage there was nothing stored to remove.
  }
  return [];
}