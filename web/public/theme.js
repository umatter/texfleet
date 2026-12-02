// Applies the theme before first paint, so a dark-mode load never flashes
// light. External file rather than inline: the server's CSP allows scripts
// from 'self' only. An explicit choice (the header toggle writes tf.theme)
// wins; otherwise the system preference governs and is tracked live.
(function () {
  var doc = document.documentElement;
  var stored = null;
  try { stored = localStorage.getItem('tf.theme'); } catch (e) { /* private mode: fall through to system */ }
  var mq = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)');
  doc.dataset.theme = stored === 'dark' || stored === 'light' ? stored
    : (mq && mq.matches ? 'dark' : 'light');
  if (mq && mq.addEventListener) {
    mq.addEventListener('change', function () {
      var chosen = null;
      try { chosen = localStorage.getItem('tf.theme'); } catch (e) { /* still no choice */ }
      if (chosen !== 'dark' && chosen !== 'light') doc.dataset.theme = mq.matches ? 'dark' : 'light';
    });
  }
})();
