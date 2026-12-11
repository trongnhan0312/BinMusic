import React from 'react';
import ReactDOM from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App';
import './index.css';
import './styles/liquid-glass.css';

// Safari can allow pinch zoom despite the viewport scale limits.
document.addEventListener('gesturestart', (event) => event.preventDefault(), { passive: false });

registerSW({
  immediate: true,
  onRegisteredSW(_swUrl, registration) {
    if (!registration) return;
    // Check for new deployments when waking the PWA on iPhone or periodically in background
    const checkUpdate = () => {
      registration.update().catch(() => {});
    };
    window.setInterval(checkUpdate, 5 * 60 * 1000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        checkUpdate();
      }
    });
  },
});

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
