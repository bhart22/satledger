// Theme for the static pages (landing, privacy, terms): applies the saved choice, or the
// system preference, before first paint, and wires any [data-theme-toggle] button. It is an
// external, blocking script so those pages' CSP can refuse inline scripts entirely.
// The app (app.html) has its own copy as a hashed inline script.
(function () {
  try {
    var stored = localStorage.getItem('btc-theme');
    var theme = stored || (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    document.documentElement.setAttribute('data-theme', theme);
  } catch (err) {
    document.documentElement.setAttribute('data-theme', 'light');
  }
  function toggleTheme() {
    var next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try { localStorage.setItem('btc-theme', next); } catch (e) {}
  }
  document.addEventListener('DOMContentLoaded', function () {
    var buttons = document.querySelectorAll('[data-theme-toggle]');
    for (var i = 0; i < buttons.length; i++) buttons[i].addEventListener('click', toggleTheme);
  });
})();
