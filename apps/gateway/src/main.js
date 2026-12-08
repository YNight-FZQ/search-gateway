import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { configurationFile, openConfigurationStore } from './config/configuration.js';
import { createLogger, errorFields } from './observability/logger.js';
import { openRequestLogs } from './observability/request-logs.js';
import { createGateway } from './http/server.js';
import { GatewayError, readSettings } from './config/settings.js';

const logger = createLogger();
let stage = 'configuration';
try {
  const filename = configurationFile();
  const settings = readSettings(process.env, { storedConfiguration: existsSync(filename) });
  logger.level = settings.logLevel;
  stage = 'storage';
  const configurationStore = await openConfigurationStore(settings, filename);
  const requestLogs = openRequestLogs(settings, dirname(filename), logger);
  stage = 'server';
  const server = createGateway(settings, { configurationStore, requestLogs, logger });
  if (configurationStore) server.once('close', () => configurationStore.close());
  server.on('error', (error) => {
    logger.error({ event: 'gateway.listen_error', ...errorFields(error) }, '搜索网关监听失败');
    process.exitCode = 1;
  });
  server.listen(settings.port, settings.host, () => {
    logger.info({ event: 'gateway.started', host: settings.host, port: settings.port }, '搜索网关已开始监听');
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => server.close());
  }
} catch (error) {
  const detail = stage === 'configuration' || error instanceof GatewayError ? error.message : undefined;
  logger.error({ event: 'gateway.start_error', stage, ...errorFields(error), detail }, '搜索网关启动失败');
  process.exitCode = 1;
}
