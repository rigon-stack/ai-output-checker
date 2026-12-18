// Runs before the page is drawn, so the saved theme and view show at once, without a flash.
// Without a saved theme, the CSS follows the system's light or dark setting.
(function () {
  var root = document.documentElement;
  root.classList.add('js');
  try {
    var theme = localStorage.getItem('aoc-theme');
    if (theme === 'light' || theme === 'dark') root.setAttribute('data-theme', theme);
    if (localStorage.getItem('aoc-view') === 'cli') root.setAttribute('data-view', 'cli');
  } catch (e) {
    // localStorage can be blocked; the page then simply starts with the defaults.
  }
})();
