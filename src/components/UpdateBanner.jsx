import React, { useEffect, useState } from 'react';
import { Download, X } from 'lucide-react';
import { checkForUpdate } from '../services/appUpdate';
import { openExternalUrl } from '../services/ipcBridge';

export default function UpdateBanner() {
  const [update, setUpdate] = useState(null);

  useEffect(() => {
    let cancelled = false;
    checkForUpdate().then((found) => {
      if (!cancelled) setUpdate(found);
    });
    return () => { cancelled = true; };
  }, []);

  if (!update) return null;

  return (
    <div className="update-banner glass-strong" role="status">
      <Download size={18} aria-hidden="true" />
      <span className="update-banner-text">Versi baru tersedia</span>
      <button type="button" className="btn-primary update-banner-action" onClick={() => openExternalUrl(update.url)}>
        Perbarui
      </button>
      <button type="button" className="update-banner-close" aria-label="Tutup" onClick={() => setUpdate(null)}>
        <X size={16} aria-hidden="true" />
      </button>
    </div>
  );
}
