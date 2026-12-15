const clampDownloadingPercent = (value) => {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.min(99, Math.round(num)));
};

export function createBatchDownloadStates(trackIds) {
  if (!Array.isArray(trackIds) || trackIds.length === 0) return {};
  const next = {};
  let firstAssigned = false;
  for (const id of trackIds) {
    if (typeof id !== 'string' || id.length === 0 || id in next) continue;
    next[id] = {
      percent: 0,
      status: firstAssigned ? 'queued' : 'downloading'
    };
    firstAssigned = true;
  }
  return next;
}

export function applyOfflineProgressEvent(prevStates, event) {
  const base = prevStates && typeof prevStates === 'object' ? prevStates : {};
  if (!event || typeof event.trackId !== 'string' || event.trackId.length === 0) {
    return base;
  }

  const { trackId, status } = event;

  if (status === 'downloading') {
    const percent = clampDownloadingPercent(event.percent);
    const existing = base[trackId];
    if (existing && existing.status === 'downloading' && existing.percent === percent) {
      return base;
    }
    return {
      ...base,
      [trackId]: { percent, status: 'downloading' }
    };
  }

  if (status === 'done' || status === 'failed') {
    if (!(trackId in base)) return base;
    const next = { ...base };
    delete next[trackId];
    return next;
  }

  return base;
}
