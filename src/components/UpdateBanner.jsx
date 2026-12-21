import React, { useEffect, useState } from 'react';
import { Download, X } from 'lucide-react';
import { canCheckForUpdate, checkForUpdate } from '../services/appUpdate';
import { openExternalUrl } from '../services/ipcBridge';

export default function UpdateBanner() {
  const [update, setUpdate] = useState(null);

  useEffect(() => {
    if (!canCheckForUpdate()) return undefined;

    let pending;
    let timeout;
    const cancel = () => {
      clearTimeout(timeout);
      pending?.abort();
      pending = null;
    };
    const refresh = async () => {
      if (document.hidden) {
        cancel();
        return;
      }
      if (pending) return;
      const request = new AbortController();
      pending = request;
      timeout = setTimeout(cancel, 10000);
      const found = await checkForUpdate(request.signal);
      if (request.signal.aborted) return;
      clearTimeout(timeout);
      pending = null;
      if (found) setUpdate(found);
    };

    refresh();
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('online', refresh);
    return () => {
      cancel();
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('online', refresh);
    };
  }, []);

  if (!update) return null;

  return (
    <div className="update-banner glass-strong" role="status">
      <Download size={18} aria-hidden="true" />
      <span className="update-banner-text">
        Update tersedia
        <small>Kymo Build {update.build}</small>
      </span>
      <button type="button" className="btn-primary update-banner-action" onClick={() => openExternalUrl(update.url)}>
        Perbarui
      </button>
      <button type="button" className="update-banner-close" aria-label="Tutup pemberitahuan update" onClick={() => setUpdate(null)}>
        <X size={16} aria-hidden="true" />
      </button>
    </div>
  );
}
