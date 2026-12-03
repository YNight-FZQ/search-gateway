import { readStorage, writeStorage } from '../shared/storage';

export type Theme = 'system' | 'light' | 'dark';
const THEME_KEY = 'search-gateway.theme';

export function initialTheme(): Theme {
  const value = readStorage('localStorage', THEME_KEY);
  return value === 'light' || value === 'dark' ? value : 'system';
}

export function saveTheme(theme: Theme) {
  writeStorage('localStorage', THEME_KEY, theme);
}
