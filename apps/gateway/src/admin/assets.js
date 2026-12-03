import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { extname } from 'node:path';

const DIST = new URL('../../../admin-web/dist/', import.meta.url);
const TYPES = new Map([
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
]);
const TEMPLATES = [
  ['channel-keys.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '搜索渠道密钥模板.xlsx'],
  ['channel-keys.csv', 'text/csv; charset=utf-8', '搜索渠道密钥模板.csv'],
];

function file(path, type, download) {
  const body = readFileSync(new URL(path, DIST));
  const headers = { 'Content-Type': type, 'Content-Length': body.length };
  if (download) headers['Content-Disposition'] = 'attachment; filename="' + path.split('/').at(-1)
    + '"; filename*=UTF-8\'\'' + encodeURIComponent(download);
  return { headers, body };
}

export function loadAdminAssets() {
  if (!existsSync(new URL('index.html', DIST))) return null;

  // 只登记构建好的资源，避免把请求路径当成本地文件名。
  const page = file('index.html', 'text/html; charset=utf-8');
  const assets = new Map([['', page], ['/', page]]);
  for (const entry of readdirSync(new URL('assets/', DIST), { withFileTypes: true })) {
    const type = TYPES.get(extname(entry.name));
    if (entry.isFile() && type) assets.set('/assets/' + entry.name, file('assets/' + entry.name, type));
  }
  for (const [name, type, download] of TEMPLATES) {
    assets.set('/templates/' + name, file('templates/' + name, type, download));
  }
  return assets;
}
