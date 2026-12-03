export function readStorage(storage: 'sessionStorage' | 'localStorage', key: string) {
  try { return window[storage].getItem(key) ?? ''; }
  catch { return ''; }
}

export function writeStorage(storage: 'sessionStorage' | 'localStorage', key: string, value: string) {
  try {
    if (value) window[storage].setItem(key, value);
    else window[storage].removeItem(key);
  } catch {}
}
