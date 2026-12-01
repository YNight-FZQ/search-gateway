import { existsSync } from 'node:fs';
import { configurationFile, openConfigurationStore } from './configuration.js';
import { createGateway } from './server.js';
import { readSettings } from './settings.js';

try {
  const filename = configurationFile();
  const settings = readSettings(process.env, { storedConfiguration: existsSync(filename) });
  const configurationStore = await openConfigurationStore(settings, filename);
  const server = createGateway(settings, { configurationStore });
  if (configurationStore) server.once('close', () => configurationStore.close());
  server.on('error', (error) => {
    console.error('搜索网关启动失败', error.code ?? error.name);
    process.exitCode = 1;
  });
  server.listen(settings.port, settings.host, () => {
    console.log(`搜索网关监听 ${settings.host}:${settings.port}`);
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => server.close());
  }
} catch (error) {
  console.error('搜索网关配置错误', error.message);
  process.exitCode = 1;
}
