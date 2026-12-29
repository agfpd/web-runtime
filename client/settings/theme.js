import { $ } from '../ui/dom.js';

// ── theme toggle (правка владельца: dark независимо от системы) ────────────────
// Три режима: auto (следует системе) → light → dark. Ранний скрипт в <head> уже
// применил сохранённый выбор до первой отрисовки; здесь — цикл и иконка.
const THEME_KEY = 'console-theme';
const THEME_ICONS = {
  auto: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 3.5v17" /><path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor" stroke="none"/></svg>',
  light: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4.2"/><path d="M12 2.5v2M12 19.5v2M4.6 4.6l1.4 1.4M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4l1.4-1.4M18 6l1.4-1.4"/></svg>',
  dark: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>',
};
const THEME_NEXT = { auto: 'light', light: 'dark', dark: 'auto' };
function currentTheme() { try { return localStorage.getItem(THEME_KEY) || 'auto'; } catch { return 'auto'; } }
function applyTheme(mode) {
  const root = document.documentElement;
  if (mode === 'auto') root.removeAttribute('data-theme'); else root.setAttribute('data-theme', mode);
  try { localStorage.setItem(THEME_KEY, mode); } catch {}
  const btn = $('themeBtn');
  btn.innerHTML = THEME_ICONS[mode] || THEME_ICONS.auto;
  btn.title = 'theme: ' + mode + ' → ' + THEME_NEXT[mode];
}
$('themeBtn').addEventListener('click', () => applyTheme(THEME_NEXT[currentTheme()] || 'light'));
applyTheme(currentTheme());
