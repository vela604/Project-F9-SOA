// ZADS Z2 shell: theme preference and primary navigation, shared by every workbench page.
// Pages also set data-theme inline in <head> to avoid a flash (see Z2_SYSTEM.md).

export const THEME_KEY = 'zads.theme.v1';

export const PAGES = Object.freeze([
  ['simulation.html', 'Simulation'],
  ['simulation-pro.html', 'Simulation Pro'],
  ['zads-fleet.html', 'Vehicle Control'],
  ['zads-bases.html', 'Ground Control'],
  ['components.html', 'Components'],
]);

export function getTheme() {
  return 'light'; // dark mode deferred until it has its own design
}

export function setTheme(theme) {
  const next = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem(THEME_KEY, next); } catch { /* private mode */ }
  dispatchEvent(new CustomEvent('zads:theme', { detail: next }));
  return next;
}

/** Fill `<header class="z-top">` with wordmark, navigation and the theme switch. */
export async function mountShell(header, current) {
  document.documentElement.dataset.theme = getTheme();
  header.innerHTML = `<a class="z-mark" href="index.html">ZADS</a>
    <nav class="z-nav" aria-label="Primary">${PAGES.map(([url, name]) =>
    `<a href="${url}"${url === current ? ' aria-current="page"' : ''}>${name}</a>`).join('')}</nav>
    <button class="z-theme" type="button"></button>`;
  const button = header.querySelector('.z-theme');
  const label = () => { button.textContent = getTheme() === 'dark' ? 'Light mode' : 'Dark mode'; };
  button.onclick = () => { setTheme(getTheme() === 'dark' ? 'light' : 'dark'); label(); };
  addEventListener('storage', (e) => { if (e.key === THEME_KEY) { document.documentElement.dataset.theme = getTheme(); label(); } });
  label();
  try { (await import('../../src/ui/zads-font.js')).loadZadsFont(); } catch { /* system font fallback */ }
}
