import { closeSync, fchmodSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';

export function ensurePrivateFile(filename) {
  mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
  const descriptor = openSync(filename, 'a', 0o600);
  try { fchmodSync(descriptor, 0o600); } finally { closeSync(descriptor); }
}
