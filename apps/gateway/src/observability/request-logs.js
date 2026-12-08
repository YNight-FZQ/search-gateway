import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { GatewayError } from '../config/settings.js';
import { errorFields } from './logger.js';
import { trackRequestLog } from './request-log-record.js';

export const LOG_REQUEST_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const BATCH_SIZE = 32;
const MAX_QUEUE = 256;
const MAX_READS = 8;

function parseFilters(params) {
  function text(name, format) {
    const value = params.get(name)?.trim();
    if (value && !format.test(value)) throw new GatewayError(400, '请求日志的筛选条件不正确');
    return value || undefined;
  }
  function number(name, minimum, maximum = Number.MAX_SAFE_INTEGER) {
    const value = text(name, /^\d{1,16}$/);
    if (value === undefined) return undefined;
    const result = Number(value);
    if (result < minimum || result > maximum) throw new GatewayError(400, '请求日志的筛选条件不正确');
    return result;
  }
  const from = number('from', 0);
  const to = number('to', 0);
  if (from !== undefined && to !== undefined && from > to) throw new GatewayError(400, '日志开始时间须早于结束时间');
  return {
    from, to, before: number('before', 1), limit: number('limit', 1, 100) ?? 50,
    route: text('route', /^[-/a-z0-9_]{1,128}$/),
    outcome: text('outcome', /^(?:success|error|aborted)$/),
    requestId: text('request_id', LOG_REQUEST_ID)?.toLowerCase(),
    provider: text('provider', /^[-a-z0-9_]{1,40}$/),
    status: number('status', 100, 599),
  };
}

function unavailable() {
  return new GatewayError(503, '请求日志暂时不可用', undefined, 'request_logs_unavailable');
}

export function openRequestLogs(settings, directory, logger) {
  const { adminKey, accessLog, requestLogDays: retentionDays, requestLogBody: bodyEnabled } = settings;
  if (!adminKey || !accessLog || !retentionDays) return null;

  let worker;
  try {
    worker = new Worker(new URL('./request-log-worker.js', import.meta.url), {
      workerData: { filename: join(directory, 'logs.sqlite'), retentionDays },
    });
  } catch (error) {
    logger.warn({ event: 'request_logs.unavailable', ...errorFields(error) }, '无法启动请求日志');
    return null;
  }

  const queued = [];
  const pending = new Map();
  let serial = 0;
  let readers = 0;
  let dropped = 0;
  let alive = true;
  let writing;
  let closing;
  const timer = setInterval(flush, 250);
  timer.unref();

  function stop(error) {
    if (!alive) return;
    alive = false;
    clearInterval(timer);
    worker.unref();
    dropped += queued.length;
    queued.length = 0;
    for (const { reject } of pending.values()) reject(unavailable());
    pending.clear();
    if (!closing) logger.warn({ event: 'request_logs.unavailable', ...errorFields(error) }, '请求日志工作线程已停止');
  }

  worker.on('error', stop);
  worker.on('exit', () => stop());
  worker.on('message', (message) => {
    if (Object.hasOwn(message, 'cleanupError')) {
      logger.warn({ event: 'request_logs.cleanup_failed', ...errorFields({ code: message.cleanupError }) }, '请求日志清理失败');
      return;
    }
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (!pending.size && !closing) worker.unref();
    if (message.ok) entry.resolve(message.result);
    else {
      const error = unavailable();
      error.code = message.code;
      entry.reject(error);
    }
  });
  worker.unref();

  function call(operation, input) {
    if (!alive) return Promise.reject(unavailable());
    const id = ++serial;
    worker.ref();
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try { worker.postMessage({ id, operation, input }); }
      catch (error) {
        pending.delete(id);
        stop(error);
        reject(unavailable());
      }
    });
  }

  function flush() {
    if (!writing && alive && queued.length) {
      const batch = queued.splice(0, BATCH_SIZE);
      writing = call('append', batch).catch((error) => {
        dropped += batch.length;
        logger.warn({ event: 'request_logs.write_failed', count: batch.length, ...errorFields(error) }, '请求日志写入失败');
      }).finally(() => {
        writing = undefined;
        if (queued.length >= BATCH_SIZE && alive) void flush();
      });
    }
    return writing;
  }

  function enqueue(buildRecord) {
    if (!alive || closing) return;
    if (queued.length >= MAX_QUEUE) { dropped++; return; }
    queued.push(buildRecord());
    if (queued.length >= BATCH_SIZE) void flush();
  }

  const recorderOptions = { bodyEnabled, enqueue, onPreviewError(requestId) {
    logger.warn({ event: 'request_logs.preview_failed', request_id: requestId }, '无法生成请求正文预览');
  } };

  async function query(operation, input) {
    if (closing || readers >= MAX_READS) throw unavailable();
    readers++;
    try {
      await flush();
      return await call(operation, input);
    } finally { readers--; }
  }

  function close() {
    if (closing) return closing;
    clearInterval(timer);
    worker.ref();
    closing = (async () => {
      let deadline;
      const drain = async () => {
        while (alive && (queued.length || writing)) await flush();
        if (alive) await call('close');
      };
      try {
        await Promise.race([drain(), new Promise((resolve) => {
          deadline = setTimeout(resolve, 3000);
        })]);
      } catch { /* 写入异常已经由工作线程汇报。 */ }
      finally {
        clearTimeout(deadline);
        await worker.terminate();
      }
    })();
    return closing;
  }

  return {
    track: (fields) => alive && !closing ? trackRequestLog(fields, recorderOptions) : null,
    async list(params) {
      const page = await query('list', parseFilters(params));
      return { ...page, enabled: true, bodyEnabled, retentionDays, dropped };
    },
    get: (requestId) => query('get', requestId),
    close,
  };
}
