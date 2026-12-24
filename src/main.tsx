import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { APP_VERSION } from './utils/version';
import './styles/app.css';

// Self-heal once if a stale cached HTML references an old dynamic chunk hash
window.addEventListener('vite:preloadError', (event) => {
  const key = `kitflow-preload-reloaded-${APP_VERSION}`;
  if (sessionStorage.getItem(key)) return;
  event.preventDefault();
  sessionStorage.setItem(key, '1');
  window.location.reload();
});

// Only reload when an EXISTING Service Worker is replaced by a newer release
if ('serviceWorker' in navigator) {
  const hadController = Boolean(navigator.serviceWorker.controller);
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return;
    reloading = true;
    window.location.reload();
  });
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
