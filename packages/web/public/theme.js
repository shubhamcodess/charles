// Applies the stored theme before first paint. Unset follows the OS.
(function () {
  try {
    var t = localStorage.getItem("theme");
    if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
  } catch (e) {
    // No storage access (private mode, blocked cookies): keep the default theme.
  }
})();
