import React, { useEffect, useState } from 'react';
import { Check, Coffee, Copy, ExternalLink, X } from 'lucide-react';
import { showToast } from '../services/toastService';

export const SAWERIA_URL = 'https://saweria.co/SiddiqNakKaya';
const SAWERIA_DISPLAY = 'saweria.co/SiddiqNakKaya';

export default function DonateModal({ onOpenExternal, onClose }) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(SAWERIA_URL);
      setCopied(true);
      showToast('Link Saweria disalin');
      setTimeout(() => setCopied(false), 2000);
    } catch {
      showToast('Gagal menyalin link', { tone: 'error' });
    }
  };

  const handleDonate = () => {
    onOpenExternal(SAWERIA_URL);
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="glass-strong animate-fadeIn create-playlist-dialog donate-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="donate-modal-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="create-playlist-head">
          <div className="create-playlist-heading">
            <Coffee size={18} color="var(--accent-color)" />
            <h3 id="donate-modal-title">Support SiddTify</h3>
          </div>
          <button type="button" className="btn-icon" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>

        <p className="donate-modal-copy">
          Suka pakai SiddTify? Kamu bisa dukung pengembangan aplikasi ini lewat Saweria —
          mendukung <strong>GoPay, QRIS, OVO, dan DANA</strong>.
        </p>

        <div className="donate-link-box">
          <span className="donate-link-text">{SAWERIA_DISPLAY}</span>
          <button
            type="button"
            className="btn-glass donate-copy-btn"
            onClick={handleCopy}
            aria-label="Copy Saweria link"
          >
            {copied ? <Check size={14} /> : <Copy size={14} />}
            <span>{copied ? 'Copied' : 'Copy'}</span>
          </button>
        </div>

        <div className="create-playlist-actions">
          <button type="button" className="btn-glass" onClick={onClose}>Close</button>
          <button type="button" className="btn-primary donate-cta-btn" onClick={handleDonate}>
            <span>Donate via Saweria</span>
            <ExternalLink size={15} />
          </button>
        </div>
      </div>
    </div>
  );
}
