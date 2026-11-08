import React, { useEffect, useState } from 'react';
import { Check, Info, X } from 'lucide-react';
import { dismissToast, subscribeToToasts } from '../services/toastService';

// Renders whatever is currently in the toast queue. Subscribes on its own so
// showing a message never re-renders the views behind it.
export default function ToastHost() {
  const [toasts, setToasts] = useState([]);

  useEffect(() => subscribeToToasts(setToasts), []);

  if (toasts.length === 0) return null;

  return (
    <div className="toast-stack" role="status" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className="toast" data-tone={toast.tone}>
          {toast.tone === 'error' ? <Info size={16} /> : <Check size={16} />}
          <span className="toast-message">{toast.message}</span>
          <button className="toast-dismiss" onClick={() => dismissToast(toast.id)} aria-label="Dismiss">
            <X size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}