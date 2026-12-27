// Landing page only. Loaded in <head>, before anything renders.
(function () {
  // Returning users go straight to the app
  try {
    if (localStorage.getItem('btc-tx-v2') || localStorage.getItem('btc-transactions') || localStorage.getItem('btc-wallets')) {
      window.location.replace('app.html');
    }
  } catch (e) {}
  // Offline support. Service workers need HTTPS (or localhost), so this is skipped on file://
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('sw.js').catch(function (e) { console.warn('Service worker registration failed:', e); });
    });
  }
})();
