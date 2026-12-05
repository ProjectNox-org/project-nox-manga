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
})();
