import { createGateway } from './server.js';
import { readSettings } from './settings.js';

try {
  const settings = readSettings();
  const server = createGateway(settings);
  server.on('error', (error) => {
    console.error('搜索网关启动失败', error.code ?? error.name);
    process.exitCode = 1;
  });
  server.listen(settings.port, settings.host, () => {
    console.log(`搜索网关监听 ${settings.host}:${settings.port}，已启用 ${settings.searchOrder.length} 个搜索渠道`);
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => server.close());
  }
} catch (error) {
  console.error('搜索网关配置错误', error.message);
  process.exitCode = 1;
}
