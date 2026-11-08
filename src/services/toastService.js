// Transient app messages ("Added to Liked Songs").
//
// A tiny emitter rather than React state lifted into App: toasts fire from
// event handlers deep in the tree and must not drag the playlist list through a
// re-render to say something. The player service keeps its own failure
// notices, which are driven by playback events rather than user actions.

const DEFAULT_DURATION_MS = 2600;
const MAX_VISIBLE = 3;

let nextId = 0;
let toasts = [];
const listeners = new Set();

function emit() {
  const snapshot = toasts;
  for (const listener of listeners) listener(snapshot);
}

export const subscribeToToasts = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const showToast = (message, { tone = 'success', duration = DEFAULT_DURATION_MS } = {}) => {
  if (!message) return null;
  const id = ++nextId;
  toasts = [...toasts, { id, message, tone }].slice(-MAX_VISIBLE);
  emit();

  const timer = setTimeout(() => dismissToast(id), duration);
  // A toast that outlives a reload would fire into nothing.
  if (typeof timer === 'object' && typeof timer?.unref === 'function') timer.unref();
  return id;
};

export const dismissToast = (id) => {
  const next = toasts.filter((toast) => toast.id !== id);
  if (next.length === toasts.length) return;
  toasts = next;
  emit();
};
