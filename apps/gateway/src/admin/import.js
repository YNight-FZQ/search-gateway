import { KEY_FORMAT, MAX_CHANNEL_KEYS, MAX_KEY_LENGTH, MAX_KEY_REMARK } from '../config/configuration.js';
import { GatewayError } from '../config/settings.js';
import { CHANNEL_REFERENCE } from '../../../../shared/channel-reference.js';

const EXCEL_TYPES = new Set(['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/vnd.ms-excel']);
const TEXT_TYPES = new Set(['text/plain', 'text/csv', 'text/tab-separated-values']);
const PROVIDER_HEADERS = new Set(['提供商', '供应商', '渠道', '搜索渠道', 'provider', 'channel']);
const KEY_HEADERS = new Set(['密钥', '秘钥', 'apikey', 'key', 'secret', 'token']);
const REMARK_HEADERS = new Set(['备注', '说明', 'remark', 'remarks', 'note', 'notes']);

const text = (value) => String(value ?? '').trim();
const normalized = (value) => text(value).toLowerCase().replace(/[\s_-]+/g, '');

function decodeText(raw) {
  if (raw[0] === 0xff && raw[1] === 0xfe) return new TextDecoder('utf-16le', { fatal: true }).decode(raw);
  if (raw[0] === 0xfe && raw[1] === 0xff) return new TextDecoder('utf-16be', { fatal: true }).decode(raw);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(raw); }
  catch { return new TextDecoder('gb18030', { fatal: true }).decode(raw); }
}

async function readTable(raw, type, limit) {
  const excel = EXCEL_TYPES.has(type);
  if (!excel && !TEXT_TYPES.has(type)) {
    throw new GatewayError(415, '请选择 CSV、TSV 或 Excel 文件');
  }
  try {
    let input = raw;
    const options = { type: 'buffer', dense: true, raw: true, sheetRows: limit + 2, sheets: 0 };
    if (!excel) {
      input = decodeText(raw);
      const first = input.split(/\r\n?|\n/).find((line) => line.trim()) ?? '';
      options.FS = ['\t', ',', '，', ';'].find((separator) => first.includes(separator));
      if (!options.FS && type === 'text/plain') {
        const rows = input.split(/\r\n?|\n/, limit + 2).map((line) =>
          /^(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(line.trim())?.slice(1) ?? [line.trim()]);
        return { rows, firstRow: 1 };
      }
      options.type = 'string';
    }
    const { read, utils } = await import('xlsx');
    const book = read(input, options);
    const sheet = book.Sheets[book.SheetNames[0]];
    if (!sheet?.['!ref']) return { rows: [], firstRow: 1 };
    const range = utils.decode_range(sheet['!ref']);
    const full = utils.decode_range(sheet['!fullref'] ?? sheet['!ref']);
    if (full.e.r - full.s.r > limit) throw new GatewayError(400, '表格行数超出一次导入的上限');
    range.e.c = Math.min(range.e.c, range.s.c + 15);
    const rows = utils.sheet_to_json(sheet, { header: 1, raw: true, blankrows: true, range });
    return { rows, firstRow: range.s.r + 1 };
  } catch (error) {
    if (error instanceof GatewayError) throw error;
    throw new GatewayError(400, '无法读取表格，请检查文件格式和编码');
  }
}

export async function parseChannelKeyImport(raw, type, channels, adminKey) {
  const limit = MAX_CHANNEL_KEYS * channels.length * 2;
  const { rows, firstRow } = await readTable(raw, type, limit);
  if (rows.length > limit + 1) throw new GatewayError(400, '表格行数超出一次导入的上限');
  const nonempty = rows.map((cells, index) => ({ cells, row: firstRow + index }))
    .filter(({ cells }) => cells.some((value) => text(value)));
  if (!nonempty.length) throw new GatewayError(400, '请提供至少一行渠道密钥');

  const first = nonempty[0].cells.map(normalized);
  const hasHeader = first.some((value) => PROVIDER_HEADERS.has(value) || KEY_HEADERS.has(value));
  const providerColumn = hasHeader ? first.findIndex((value) => PROVIDER_HEADERS.has(value)) : 0;
  const keyColumn = hasHeader ? first.findIndex((value) => KEY_HEADERS.has(value)) : 1;
  const remarkColumn = hasHeader ? first.findIndex((value) => REMARK_HEADERS.has(value)) : 2;
  if (providerColumn < 0 || keyColumn < 0) throw new GatewayError(400, '表头需要包含提供商和密钥两列');
  if (hasHeader) nonempty.shift();
  if (!nonempty.length) throw new GatewayError(400, '表头下面没有可导入的密钥');
  const providers = new Map();
  for (const { id } of channels) {
    providers.set(normalized(id), id);
    const name = CHANNEL_REFERENCE[id]?.name;
    if (name) providers.set(normalized(name), id);
  }
  if (providers.has('custom')) providers.set('自定义', 'custom');
  if (providers.has('brave')) providers.set('bravesearch', 'brave');

  return nonempty.map(({ cells, row }) => {
    const line = '第 ' + row + ' 行';
    const provider = providers.get(normalized(cells[providerColumn]));
    if (!provider) throw new GatewayError(400, line + '的提供商未识别，请使用后台渠道名称');
    const rawKey = cells[keyColumn];
    if (rawKey != null && typeof rawKey !== 'string') {
      throw new GatewayError(400, line + '的密钥请在 Excel 中设为文本');
    }
    const secret = text(rawKey);
    if (!KEY_FORMAT.test(secret) || secret.length > MAX_KEY_LENGTH) {
      throw new GatewayError(400, line + '需要填写一枚完整的密钥');
    }
    if (secret === adminKey) throw new GatewayError(400, line + '与管理员密钥重复');
    const remark = remarkColumn < 0 ? '' : text(cells[remarkColumn]);
    if (remark.length > MAX_KEY_REMARK) throw new GatewayError(400, line + '备注不能超过 ' + MAX_KEY_REMARK + ' 个字符');
    return { provider, secret, remark };
  });
}
