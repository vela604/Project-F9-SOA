// Classic script: must run before any module so that import and boot failures are visible.
(function bootGuard() {
  function paint(message) {
    var mount = function () {
      var box = document.getElementById('f9-boot-error');
      if (!box) {
        box = document.createElement('pre');
        box.id = 'f9-boot-error';
        box.setAttribute('role', 'alert');
        document.body.appendChild(box);
      }
      box.textContent = 'BOOT / RUNTIME ERROR\n' + String(message);
      document.body.setAttribute('data-f9-error', '1');
    };
    if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);
    console.error('[f9]', message);
  }
  window.f9ShowError = function (error) {
    paint((error && (error.stack || error.message)) || String(error));
  };
  window.addEventListener('error', function (event) {
    paint((event.error && (event.error.stack || event.error.message)) || event.message || 'unknown error');
  });
  window.addEventListener('unhandledrejection', function (event) {
    var reason = event.reason;
    paint((reason && (reason.stack || reason.message)) || String(reason));
  });
})();
