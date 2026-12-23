// The Light and Dark buttons, the same on every page. theme.js has already set a saved choice before the page is drawn.
const root = document.documentElement;
const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
let fadeTimer = 0;

export function startTheme() {
  const light = document.getElementById('tab-light'), dark = document.getElementById('tab-dark');
  const show = () => {
    const chosen = root.getAttribute('data-theme'), now = chosen || (systemDark.matches ? 'dark' : 'light');
    light.setAttribute('aria-pressed', String(now === 'light'));
    dark.setAttribute('aria-pressed', String(now === 'dark'));
    return now;
  };
  const choose = (theme) => {
    if (theme === show()) return;
    try { window.localStorage.setItem('aoc-theme', theme); } catch (e) { /* not available: nothing is remembered */ }
    clearTimeout(fadeTimer);
    // Hover transitions are switched off while all colors change together.
    root.setAttribute('data-fade', 'on');
    root.setAttribute('data-theme', theme);
    fadeTimer = setTimeout(() => root.removeAttribute('data-fade'), 300);
    show();
  };
  light.addEventListener('click', () => choose('light'));
  dark.addEventListener('click', () => choose('dark'));
  systemDark.addEventListener('change', show);
  show();
}
