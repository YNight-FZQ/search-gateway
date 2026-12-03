import { GatewayError } from '../config/settings.js';

export function minuteLimiter(limit, message, logCode) {
  const windows = new Map();
  return (owner) => {
    const now = Date.now();
    let window = windows.get(owner);
    if (!window || window.until <= now) {
      window = { count: 0, until: now + 60_000 };
      windows.delete(owner);
      windows.set(owner, window);
      if (windows.size > 4096) windows.delete(windows.keys().next().value);
    }
    if (window.count >= limit) throw new GatewayError(429, message, 'too_many_requests', logCode);
    window.count++;
  };
}
