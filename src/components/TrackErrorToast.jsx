import React, { useCallback, useEffect, useRef, useState } from 'react';
import { audioPlayer } from '../services/audioPlayer';

const TOAST_DURATION_MS = 3200;

const REASON_TEXT = {
  'playback-failed': 'source stream tidak bisa diputar',
  'no-full-length-source': 'versi penuh tidak ditemukan',
  'no-provider-match': 'tidak ada sumber yang cocok',
  'resolve-timeout': 'pencarian terlalu lama',
  'resolver-threw': 'resolver gagal merespons',
  aborted: 'pencarian stream dibatalkan',
  'bridge-threw': 'gagal menghubungi pemutar',
  'bridge-unavailable': 'layanan pemutar tidak tersedia',
  'yt-dlp-not-installed': 'yt-dlp belum terpasang',
  'no-audio-url': 'tidak ada URL audio'
};

const describeReason = (reason) => REASON_TEXT[reason] || 'tidak bisa diputar';

// Subscribes on its own instead of lifting the failure into App state: a skipped
// track must not re-render the playlist behind it.
export default function TrackErrorToast() {
  const [notice, setNotice] = useState(null);
  const timerRef = useRef(null);

  const show = useCallback((next) => {
    if (timerRef.current) clearTimeout(timerRef.current);
    setNotice(next);
    timerRef.current = setTimeout(() => setNotice(null), next.duration || TOAST_DURATION_MS);
  }, []);

  useEffect(() => {
    const unsubscribe = audioPlayer.subscribe((event, payload) => {
      if (event === 'loadfailed') {
        show({
          key: `failed:${payload?.track?.id}`,
          title: 'Gagal memuat lagu',
          detail: payload?.track?.title ? `${payload.track.title} — ${describeReason(payload.reason)}` : describeReason(payload.reason)
        });
        return;
      }
      if (event === 'queueexhausted') {
        show({
          key: 'exhausted',
          title: 'Playlist tidak bisa diputar',
          detail: 'Tidak ada lagu yang bisa dimuat. Lewati sisanya atau hapus lagu bermasalah dari playlist.'
        });
      }
    });

    return () => {
      unsubscribe();
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [show]);

  if (!notice) return null;

  return (
    <div className="track-toast" role="alert" data-kind={notice.key.startsWith('exhausted') ? 'stalled' : 'failed'}>
      <div className="track-toast-text">
        <strong className="track-toast-title">{notice.title}</strong>
        {notice.detail && <span className="track-toast-detail">{notice.detail}</span>}
      </div>
      <button className="track-toast-dismiss" onClick={() => setNotice(null)} aria-label="Dismiss notification">&times;</button>
    </div>
  );
}