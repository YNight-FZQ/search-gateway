import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { ensurePrivateFile } from '../config/private-file.js';

const { filename, retentionDays } = workerData;
const retentionMs = retentionDays * 86_400_000;
ensurePrivateFile(filename);
const db = new DatabaseSync(filename);
db.exec([
  'PRAGMA busy_timeout = 1000',
  'PRAGMA foreign_keys = ON',
  'PRAGMA journal_mode = WAL',
  'PRAGMA synchronous = NORMAL',
  'CREATE TABLE IF NOT EXISTS request_logs (' +
    'id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT UNIQUE NOT NULL, time_ms INTEGER NOT NULL, ' +
    'method TEXT NOT NULL, route TEXT NOT NULL, status_code INTEGER, error_status_code INTEGER, ' +
    'outcome TEXT NOT NULL, duration_ms INTEGER NOT NULL, client_ip TEXT, authorization TEXT, protocol TEXT, ' +
    'streaming INTEGER, error_code TEXT, system_error_code TEXT, request_bytes INTEGER, decoded_request_bytes INTEGER, ' +
    'providers TEXT NOT NULL, events TEXT NOT NULL, events_truncated INTEGER NOT NULL, ' +
    'request_body TEXT, response_body TEXT)',
  'CREATE INDEX IF NOT EXISTS request_logs_time ON request_logs(time_ms)',
  'CREATE INDEX IF NOT EXISTS request_logs_route ON request_logs(route, id)',
  'CREATE INDEX IF NOT EXISTS request_logs_status ON request_logs(COALESCE(error_status_code, status_code), id)',
  'CREATE TABLE IF NOT EXISTS request_log_channels (' +
    'log_id INTEGER REFERENCES request_logs(id) ON DELETE CASCADE, provider TEXT NOT NULL, PRIMARY KEY (log_id, provider))',
  'CREATE INDEX IF NOT EXISTS request_log_channels_lookup ON request_log_channels(provider, log_id)',
].join('; '));

const columns = [
  'request_id', 'time_ms', 'method', 'route', 'status_code', 'error_status_code', 'outcome', 'duration_ms',
  'client_ip', 'authorization', 'protocol', 'streaming', 'error_code', 'providers',
];
const detailColumns = [...columns, 'system_error_code', 'request_bytes', 'decoded_request_bytes', 'events',
  'events_truncated', 'request_body', 'response_body'];
const insert = db.prepare('INSERT INTO request_logs (' + detailColumns.join(', ') + ') VALUES (' +
  detailColumns.map((name) => ':' + name).join(', ') + ') ON CONFLICT(request_id) DO NOTHING RETURNING id');
const addChannel = db.prepare('INSERT INTO request_log_channels (log_id, provider) VALUES (?, ?)');
const find = db.prepare('SELECT id, ' + detailColumns.join(', ') + ' FROM request_logs WHERE request_id = ? AND time_ms >= ?');
const purge = db.prepare('DELETE FROM request_logs WHERE time_ms < ?');
const cutoff = () => Date.now() - retentionMs;

function clean() {
  try { purge.run(cutoff()); }
  catch (error) { parentPort.postMessage({ cleanupError: error.code }); }
}

function append(records) {
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const record of records) {
      const { providers, events, requestPreview, responsePreview, ...fields } = record;
      const row = insert.get({ ...fields, providers: JSON.stringify(providers), events: JSON.stringify(events),
        request_body: requestPreview ? JSON.stringify(requestPreview) : null,
        response_body: responsePreview ? JSON.stringify(responsePreview) : null });
      if (row) for (const provider of providers) addChannel.run(row.id, provider);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function list({ before, from, to, route, status, outcome, requestId, provider, limit }) {
  const clauses = ['time_ms >= ?'];
  const args = [Math.max(cutoff(), from ?? 0)];
  for (const [clause, value] of [
    ['id < ?', before], ['time_ms <= ?', to], ['route = ?', route],
    ['COALESCE(error_status_code, status_code) = ?', status], ['outcome = ?', outcome], ['request_id = ?', requestId],
    ['id IN (SELECT log_id FROM request_log_channels WHERE provider = ?)', provider],
  ]) {
    if (value !== undefined) { clauses.push(clause); args.push(value); }
  }
  const rows = db.prepare('SELECT id, ' + columns.join(', ') +
    ', (request_body IS NOT NULL OR response_body IS NOT NULL) AS has_preview FROM request_logs WHERE ' +
    clauses.join(' AND ') + ' ORDER BY id DESC LIMIT ?').all(...args, limit + 1);
  const items = rows.slice(0, limit);
  return {
    items: items.map((row) => ({ ...row, providers: JSON.parse(row.providers), has_preview: !!row.has_preview })),
    nextCursor: rows.length > limit ? items.at(-1).id : null,
  };
}

function get(requestId) {
  const row = find.get(requestId, cutoff());
  if (!row) return null;
  const { request_body, response_body, providers, events, ...summary } = row;
  return { ...summary, providers: JSON.parse(providers), events: JSON.parse(events),
    requestPreview: request_body ? JSON.parse(request_body) : null,
    responsePreview: response_body ? JSON.parse(response_body) : null };
}

clean();
const cleaner = setInterval(clean, 3_600_000);
cleaner.unref();
const operations = { append, list, get };
parentPort.on('message', ({ id, operation, input }) => {
  try {
    if (operation === 'close') {
      clearInterval(cleaner);
      db.close();
      parentPort.postMessage({ id, ok: true });
      parentPort.close();
      return;
    }
    const result = operations[operation](input);
    parentPort.postMessage({ id, ok: true, result });
  } catch (error) {
    parentPort.postMessage({ id, ok: false, code: error.code });
  }
});
