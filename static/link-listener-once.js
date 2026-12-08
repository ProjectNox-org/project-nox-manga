// Loaded from app.html as an external file so script-src needs no 'unsafe-inline' (B-004).
(function () {
  if (typeof HTMLLinkElement !== 'undefined' && HTMLLinkElement.prototype.addEventListener) {
    var _origLinkAdd = HTMLLinkElement.prototype.addEventListener;
    HTMLLinkElement.prototype.addEventListener = function (type, fn, opts) {
      if ((type === 'load' || type === 'error') && !opts) {
        return _origLinkAdd.call(this, type, fn, { once: true });
      }
      return _origLinkAdd.call(this, type, fn, opts);
    };
  }

  // Upgrade preloaded Google Fonts stylesheet asynchronously without render-blocking first paint or violating strict CSP
  try {
    var fontLinks = document.querySelectorAll('link[data-async-font]');
    for (var i = 0; i < fontLinks.length; i++) {
      fontLinks[i].setAttribute('rel', 'stylesheet');
    }
  } catch {
    /* bootstrap non-fatal */
  }

  // Pre-seed adaptive performance tier on <html> before Svelte hydration
  try {
    var nav = navigator || {};
    var conn = nav.connection || nav.mozConnection || nav.webkitConnection;
    var mem = Number(nav.deviceMemory || 0);
    var cores = Number(nav.hardwareConcurrency || 0) || 4;
    var mobile = (window.innerWidth || 1024) <= 768 || Boolean(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
    if (!(mem > 0)) mem = cores <= 2 ? 2 : mobile ? 4 : 8;
    var eff = String((conn && conn.effectiveType) || '4g').toLowerCase();
    var reduced = Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    var tier = 2;
    if (reduced || (conn && conn.saveData) || mem <= 1.5 || cores <= 2 || eff === 'slow-2g' || eff === '2g') {
      tier = 0;
    } else if (mem <= 2.5 || eff === '3g' || (mobile && cores <= 4 && mem <= 3)) {
      tier = 1;
    } else if (mem >= 6 && cores >= 6 && !mobile && eff === '4g') {
      tier = 3;
    }
    document.documentElement.dataset.perfTier = String(tier);
  } catch {
    /* bootstrap non-fatal */
  }
})();
