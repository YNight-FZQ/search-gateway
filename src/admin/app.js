import { CHANNEL_REFERENCE } from './channel-reference.js';

const PREFIX = '/gateway-admin/api';
const NAMES = Object.fromEntries(Object.entries(CHANNEL_REFERENCE).map(([id, channel]) => [id, channel.name]));
const $ = (id) => document.getElementById(id);
const numbers = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 3 });
const KEY_FORMAT = /^[!-~]+$/;
const SESSION_KEY = 'search-gateway.admin-session';
const THEME_KEY = 'search-gateway.theme';
const IMPORT_FILE_TYPES = {
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};
let adminToken = '';
let config;
let selected;
let pane = 'channels';
let dirty = false;
let busy = false;
let editing;
let importing;
let quotas = new Map();

function node(tag, text, className) {
  const item = document.createElement(tag);
  if (text !== undefined) item.textContent = text;
  if (className) item.className = className;
  return item;
}

function button(label, action, { disabled = false, className } = {}) {
  const item = node('button', label, className);
  item.type = 'button';
  item.disabled = disabled;
  item.addEventListener('click', action);
  return item;
}

function checkbox(label, checked, change) {
  const wrapper = node('label', undefined, 'check-label');
  const input = node('input');
  input.type = 'checkbox';
  input.checked = checked;
  input.addEventListener('change', () => change(input.checked));
  wrapper.append(input, document.createTextNode(label));
  return wrapper;
}

function notify(id, text, kind = '') {
  const item = $(id);
  item.textContent = text;
  item.classList.toggle('error', kind === 'error');
  item.classList.toggle('success', kind === 'success');
}

function getStoredValue(storage, key) {
  try { return window[storage].getItem(key) ?? ''; }
  catch { return ''; }
}

function setStoredValue(storage, key, value) {
  try {
    if (value) window[storage].setItem(key, value);
    else window[storage].removeItem(key);
  } catch {}
}

async function request(path, method = 'GET', body, { token = adminToken, type = 'application/json' } = {}) {
  const headers = { Authorization: 'Bearer ' + token };
  if (body !== undefined) headers['Content-Type'] = type;
  const response = await fetch(PREFIX + path, { method, headers, cache: 'no-store', redirect: 'error',
    body: type === 'application/json' ? JSON.stringify(body) : body });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    const error = new Error(data?.error?.message || '后台请求失败，请检查连接');
    error.status = response.status;
    throw error;
  }
  return data;
}

function showLogin(message = '') {
  adminToken = '';
  setStoredValue('sessionStorage', SESSION_KEY, '');
  config = undefined;
  dirty = false;
  quotas.clear();
  pane = 'channels';
  selected = undefined;
  for (const id of ['key-dialog', 'bulk-key-dialog', 'provider-import-dialog']) {
    if ($(id).open) $(id).close();
  }
  $('key-value').value = '';
  $('bulk-key-values').value = '';
  $('provider-import-text').value = '';
  $('provider-import-file').value = '';
  $('channel-detail').replaceChildren();
  $('gateway-list').replaceChildren();
  $('channel-list').replaceChildren();
  $('runtime-view').open = false;
  $('runtime-channels').replaceChildren();
  $('runtime-upstream').textContent = '暂无统计';
  $('runtime-stream').textContent = '';
  $('runtime-since').textContent = '';
  $('workspace').hidden = true;
  $('sign-in').hidden = false;
  $('admin-key').value = '';
  $('admin-key').focus();
  notify('login-notice', message, message ? 'error' : '');
}

function syncActions() {
  $('save').disabled = !dirty || busy;
  $('reload').disabled = busy;
  $('import-channel-table').disabled = busy;
  $('import-channel-table').hidden = pane !== 'channels';
  $('apply-provider-import').disabled = busy;
  $('provider-import-file').disabled = busy;
  $('provider-import-text').disabled = busy || Boolean($('provider-import-file').files?.length);
  $('refresh-quotas').disabled = dirty || busy;
  $('refresh-quotas').hidden = pane !== 'channels';
  $('refresh-runtime').disabled = busy;
  $('sign-out').disabled = busy;
  $('channels-view').inert = busy;
  $('keys-view').inert = busy;
}

function changed() {
  dirty = true;
  quotas.clear();
  notify('notice', '有待保存的修改');
  syncActions();
}

function channelStatus(channel) {
  if (!channel.enabled) return ['已停用', ''];
  const ready = (!channel.hasBaseUrl || channel.baseUrl) && (channel.keyless || channel.keys.some((key) => key.enabled));
  return ready ? ['已启用', 'live'] : ['待配置', 'paused'];
}

function badge(text, kind) {
  return node('span', text, ['badge', kind].filter(Boolean).join(' '));
}

function maskedKey(key) {
  if (!key.secret) return key.masked;
  return '••••' + (key.secret.length > 4 ? key.secret.slice(-4) : '');
}

async function writeClipboard(loadSecret) {
  if (navigator.clipboard?.write && typeof ClipboardItem === 'function') {
    try {
      const content = loadSecret.then((secret) => new Blob([secret], { type: 'text/plain' }));
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': content })]);
      return;
    } catch {}
  }
  const secret = await loadSecret;
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(secret); return; }
    catch {}
  }
  const focus = document.activeElement;
  const input = node('textarea', undefined, 'clipboard-input');
  input.readOnly = true;
  input.tabIndex = -1;
  input.value = secret;
  document.body.append(input);
  input.focus();
  input.select();
  try {
    if (!document.execCommand('copy')) throw new Error('无法写入浏览器剪贴板');
  } finally {
    input.value = '';
    input.remove();
    focus?.focus();
  }
}

async function copyKey(key, channel) {
  try {
    const secret = key.secret ? Promise.resolve(key.secret)
      : request('/copy-key', 'POST', { channel: channel.id, keyId: key.id }).then((data) => data.secret);
    await writeClipboard(secret);
    notify('notice', '密钥已复制', 'success');
  } catch (error) {
    if (error.status === 401) showLogin(error.message);
    else notify('notice', error.message, 'error');
  }
}

function renderChannelList() {
  const list = $('channel-list');
  const enabled = config.channels.filter((channel) => channelStatus(channel)[1] === 'live').length;
  $('channel-count').textContent = `已启用 ${enabled}`;
  list.replaceChildren(...config.channels.map((channel) => {
    const item = node('li');
    const control = button('', () => { selected = channel.id; renderChannels(); }, { className: 'channel-button' });
    if (channel.id === selected) control.setAttribute('aria-current', 'true');
    control.append(node('strong', NAMES[channel.id] ?? channel.id), badge(...channelStatus(channel)));
    item.append(control);
    return item;
  }));
}

function moveChannel(index, distance) {
  const target = index + distance;
  if (target < 0 || target >= config.channels.length) return;
  const [channel] = config.channels.splice(index, 1);
  config.channels.splice(target, 0, channel);
  changed();
  renderChannels();
}

function renderChannels() {
  const index = Math.max(0, config.channels.findIndex((channel) => channel.id === selected));
  const channel = config.channels[index];
  selected = channel.id;
  renderChannelList();
  const panel = $('channel-detail');
  const heading = node('div', undefined, 'panel-heading');
  const title = node('div');
  title.append(node('h2', NAMES[channel.id] ?? channel.id), node('p', `搜索优先级 ${index + 1}`));
  const tools = node('div', undefined, 'actions');
  tools.append(
    checkbox('启用渠道', channel.enabled, (enabled) => { channel.enabled = enabled; changed(); renderChannelList(); }),
    button('上移', () => moveChannel(index, -1), { disabled: index === 0 }),
    button('下移', () => moveChannel(index, 1), { disabled: index === config.channels.length - 1 }),
  );
  heading.append(title, tools);
  panel.replaceChildren(heading);

  if (channel.hasBaseUrl || channel.allowsKeyless) {
    const options = node('div', undefined, 'channel-options');
    if (channel.hasBaseUrl) {
      const label = node('label', '渠道接口地址', 'field');
      label.htmlFor = 'channel-address';
      const input = node('input');
      input.id = label.htmlFor;
      input.type = 'url';
      input.placeholder = 'https://search.example.org';
      input.value = channel.baseUrl;
      input.addEventListener('input', () => { channel.baseUrl = input.value; changed(); renderChannelList(); });
      options.append(label, input);
    }
    if (channel.allowsKeyless) {
      options.append(checkbox('没有可用密钥时使用免密钥接口', channel.keyless, (keyless) => {
        channel.keyless = keyless; changed(); renderChannels();
      }));
    }
    panel.append(options);
  }

  const header = node('div', undefined, 'section-heading');
  const actions = node('div', undefined, 'actions');
  if (channel.keyless) actions.append(button('测试免密钥接口', () => testKey(channel, null)));
  actions.append(
    button('批量导入', () => openBulkKeyDialog(channel.keys, channel)),
    button('添加渠道密钥', () => openKeyDialog(channel.keys, undefined, false), { className: 'primary' }),
  );
  header.append(node('h3', '渠道密钥'), actions);
  const rows = node('div', undefined, 'key-list');
  renderKeys(rows, channel.keys, channel);
  panel.append(header, rows);
}

function quotaText(quota) {
  const windows = quota?.windows?.filter(({ remaining }) => Number.isFinite(remaining)) ?? [];
  const window = windows.find(({ window }) => window && window !== 'per_second') ?? windows.at(0);
  if (!window) return '';
  return `剩余 ${numbers.format(window.remaining)} ${window.unit === 'requests' ? '次' : '积分'}`;
}

function renderKeys(container, list, channel) {
  if (!list.length) {
    container.replaceChildren(node('p', channel ? '还没有渠道密钥' : '还没有网关密钥', 'empty'));
    return;
  }
  container.replaceChildren(...list.map((key, index) => {
    const row = node('div', undefined, 'key-row');
    const meta = node('div', undefined, 'key-meta');
    const label = key.label || `${channel ? '密钥' : '客户端密钥'} ${index + 1}`;
    meta.append(node('strong', label), node('span', maskedKey(key), 'masked'));
    if (key.secret) meta.append(node('small', '待保存'));
    if (key.remark) meta.append(node('small', key.remark, 'key-remark'));
    if (channel && key.lastStatus != null && !key.secret) {
      const result = typeof key.lastStatus === 'number' ? `HTTP ${key.lastStatus}` : key.lastStatus;
      const when = key.lastAttemptAt ? ' · ' + new Date(key.lastAttemptAt).toLocaleString('zh-CN') : '';
      meta.append(node('small', `最近请求 ${result}${when}`));
    }
    if (channel && key.cooldownUntil && !key.secret) meta.append(node('small', '冷却至 ' + new Date(key.cooldownUntil).toLocaleString('zh-CN')));
    const quota = channel ? quotaText(quotas.get(channel.id + ':' + key.id)) : '';
    if (quota) meta.append(node('small', quota));
    if (!channel && key.usageAdmin) meta.append(node('small', '可查看渠道额度'));
    const actions = node('div', undefined, 'actions');
    const status = !key.enabled ? ['已停用', ''] : key.cooldownUntil && !key.secret ? ['冷却中', 'paused'] : ['已启用', 'live'];
    actions.append(badge(...status));
    if (channel || key.secret) actions.append(button('复制密钥', () => void copyKey(key, channel)));
    if (channel) actions.append(button('测试', () => testKey(channel, key), { disabled: !key.id || Boolean(key.secret) }));
    actions.append(button('编辑', () => openKeyDialog(list, index, !channel)), button('删除', () => {
      list.splice(index, 1); changed(); render();
    }, { className: 'danger' }));
    row.append(meta, actions);
    return row;
  }));
}

function render() {
  const channels = pane === 'channels';
  $('tab-channels').toggleAttribute('aria-current', channels);
  $('tab-keys').toggleAttribute('aria-current', !channels);
  $(channels ? 'tab-channels' : 'tab-keys').setAttribute('aria-current', 'page');
  $('page-title').textContent = channels ? '搜索渠道' : '网关密钥';
  $('page-caption').textContent = channels ? '按列表顺序尝试已启用的渠道。' : '启停或撤销密钥后，保存即应用到新的请求。';
  $('channels-view').hidden = !channels;
  $('keys-view').hidden = channels;
  $('runtime-view').hidden = !channels;
  if (channels) renderChannels();
  else renderKeys($('gateway-list'), config.gatewayKeys);
  syncActions();
}

async function renderRuntime() {
  const { startedAt, upstream, streamFirstEvent, channels } = await request('/runtime');
  const status = typeof upstream.lastStatus === 'number' ? 'HTTP ' + upstream.lastStatus : upstream.lastStatus;
  $('runtime-upstream').textContent = status
    ? `New API 最近响应 ${status}，等待响应头 ${numbers.format(upstream.lastMs)} 毫秒`
    : 'New API 暂无请求';
  $('runtime-stream').textContent = streamFirstEvent.count
    ? `最近一次联网对话首个流事件用时 ${numbers.format(streamFirstEvent.lastMs)} 毫秒`
    : '暂无联网流式对话';
  $('runtime-since').textContent = '统计起始时间 ' + new Date(startedAt).toLocaleString('zh-CN');
  $('runtime-channels').replaceChildren(...channels.map((channel) => {
    const row = node('tr');
    const name = node('th', NAMES[channel.provider] ?? channel.provider);
    name.scope = 'row';
    const timeoutRate = channel.attempts ? numbers.format(channel.timeouts / channel.attempts * 100) + '%' : '暂无';
    const lastSuccess = channel.lastSuccessAt ? new Date(channel.lastSuccessAt).toLocaleString('zh-CN') : '暂无';
    row.append(name, ...[numbers.format(channel.attempts), timeoutRate, numbers.format(channel.quotaErrors),
      numbers.format(channel.fallbacks), lastSuccess].map((value) => node('td', value)));
    return row;
  }));
}

function openKeyDialog(list, index, gateway) {
  const key = list[index];
  editing = { list, index, gateway };
  $('key-dialog-title').textContent = key ? '编辑密钥' : gateway ? '添加网关密钥' : '添加渠道密钥';
  $('key-label').value = key?.label ?? '';
  $('key-value').value = '';
  $('key-value').required = !key;
  $('key-value').placeholder = key ? '留空保留现有密钥' : '';
  $('key-help').textContent = key ? `当前密钥 ${maskedKey(key)}` : '列表仅显示密钥末四位。';
  $('key-remark').value = key?.remark ?? '';
  $('key-enabled').checked = key?.enabled ?? true;
  $('quota-toggle').hidden = !gateway;
  $('key-usage-admin').checked = key?.usageAdmin ?? false;
  notify('key-notice', '');
  $('key-dialog').showModal();
}

function openBulkKeyDialog(list, channel) {
  importing = { list, gateway: !channel };
  $('bulk-key-title').textContent = channel ? `批量导入 ${NAMES[channel.id] ?? channel.id} 密钥` : '批量导入网关密钥';
  $('bulk-key-values').value = '';
  $('bulk-key-commas').checked = false;
  notify('bulk-key-notice', '');
  $('bulk-key-dialog').showModal();
}

function prepareBulkKeys(list, entries, gateway = false) {
  const seen = new Set(list.map((key) => key.secret));
  const additions = [];
  for (const { secret, remark } of entries) {
    if (seen.has(secret)) continue;
    seen.add(secret);
    const key = { secret, remark, label: '', enabled: true, imported: true };
    if (gateway) key.usageAdmin = false;
    additions.push(key);
  }
  const limit = gateway ? 4096 : 256;
  if (list.filter((key) => key.imported).length + additions.length > limit) {
    throw new Error(`每张列表最多可保存 ${limit} 枚密钥，请减少本次导入数量`);
  }
  return additions;
}

function showImported(dialog, added, skipped) {
  $(dialog).close();
  changed(); render();
  const duplicates = skipped ? `，跳过 ${skipped} 枚重复密钥` : '';
  notify('notice', `已加入 ${added} 枚密钥${duplicates}。点击「保存配置」使其生效。`, 'success');
  if (!busy) $('save').focus();
}

function configurationKeys(data) {
  return data.channels.flatMap((channel) => channel.keys).concat(data.gatewayKeys);
}

async function update(work, notice = 'notice') {
  if (busy) return;
  busy = true;
  syncActions();
  try { await work(); }
  catch (error) {
    if (error.status === 401) showLogin(error.message);
    else notify(notice, error.message, 'error');
  } finally { busy = false; syncActions(); }
}

function testKey(channel, key) {
  if (dirty) { notify('notice', '请先保存配置，再测试密钥', 'error'); return; }
  void update(async () => {
    const label = key?.label ?? NAMES[channel.id];
    notify('notice', `正在测试 ${label}`);
    const result = await request('/test', 'POST', { channel: channel.id, keyId: key?.id });
    notify('notice', result.ok ? `${label} 测试成功，返回 ${result.results} 条结果，用时 ${result.elapsedMs} 毫秒`
      : `${label} 测试失败（HTTP ${result.status}）${result.message}`, result.ok ? 'success' : 'error');
  });
}

async function enterWorkspace(key) {
  $('admin-key').value = '';
  $('admin-key').disabled = true;
  $('sign-in-button').disabled = true;
  notify('login-notice', key ? '正在验证密钥' : '正在恢复登录');
  try {
    if (key) {
      const session = await request('/session', 'POST', undefined, { token: key });
      adminToken = session.token;
    }
    config = await request('/config');
    setStoredValue('sessionStorage', SESSION_KEY, adminToken);
    $('sign-in').hidden = true;
    $('workspace').hidden = false;
    notify('notice', '');
    render();
  } catch (error) { showLogin(error.message); }
  finally {
    $('sign-in-button').disabled = false;
    $('admin-key').disabled = false;
    if (!$('sign-in').hidden) $('admin-key').focus();
  }
}

$('sign-in-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!$('sign-in-button').disabled) void enterWorkspace($('admin-key').value.trim());
});
$('tab-channels').addEventListener('click', () => { pane = 'channels'; render(); });
$('tab-keys').addEventListener('click', () => { pane = 'keys'; render(); });
$('sign-out').addEventListener('click', () => {
  if (dirty && !window.confirm('放弃待保存的修改并退出？')) return;
  const token = adminToken;
  showLogin();
  void request('/session', 'DELETE', undefined, { token }).catch(() => {});
});
$('reload').addEventListener('click', () => {
  if (dirty && !window.confirm('放弃待保存的修改并重新加载？')) return;
  void update(async () => {
    config = await request('/config'); dirty = false; quotas.clear(); render();
    notify('notice', '已加载当前配置', 'success');
  });
});
$('save').addEventListener('click', () => void update(async () => {
  const draftKeys = configurationKeys(config);
  const imported = draftKeys.filter((key) => key.imported).length;
  config = await request('/config', 'PUT', config);
  dirty = false; quotas.clear(); render();
  const skipped = imported ? draftKeys.length - configurationKeys(config).length : 0;
  let message = '配置已保存并生效';
  if (imported) message += `，导入 ${imported - skipped} 枚密钥`;
  if (skipped) message += `，跳过 ${skipped} 枚重复密钥`;
  notify('notice', message, 'success');
}));
$('refresh-quotas').addEventListener('click', () => void update(async () => {
  notify('notice', '正在查询渠道额度');
  const result = await request('/quotas');
  if (result.revision !== config.revision) throw new Error('配置已更新，请重新加载');
  quotas.clear();
  for (const channel of config.channels) {
    const savedKeys = channel.keys.filter((key) => key.enabled);
    const row = result.channels.find(({ provider }) => provider === channel.id);
    for (const item of row?.quotas ?? []) {
      const key = savedKeys[item.key_slot - 1];
      if (key && item.quota) quotas.set(channel.id + ':' + key.id, item.quota);
    }
  }
  renderChannels();
  notify('notice', quotas.size ? `已读取 ${quotas.size} 枚密钥的额度信息` : '当前渠道暂无可读额度');
}));
$('runtime-view').addEventListener('toggle', () => {
  if ($('runtime-view').open && adminToken) void update(renderRuntime);
});
$('refresh-runtime').addEventListener('click', () => void update(renderRuntime));
$('add-gateway-key').addEventListener('click', () => openKeyDialog(config.gatewayKeys, undefined, true));
$('import-gateway-keys').addEventListener('click', () => openBulkKeyDialog(config.gatewayKeys));
$('cancel-key').addEventListener('click', () => $('key-dialog').close());
$('key-dialog').addEventListener('close', () => { $('key-value').value = ''; editing = undefined; });
$('key-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const { list, index, gateway } = editing;
  const secret = $('key-value').value.trim();
  if (secret && !KEY_FORMAT.test(secret)) { notify('key-notice', '密钥只能使用无空格的 ASCII 字符', 'error'); return; }
  if (index === undefined && !secret) { notify('key-notice', '请填写完整密钥', 'error'); return; }
  const previous = list[index];
  const key = { ...previous, label: $('key-label').value.trim() || previous?.label || '新密钥',
    remark: $('key-remark').value.trim(), enabled: $('key-enabled').checked };
  if (secret) key.secret = secret;
  if (gateway) key.usageAdmin = $('key-usage-admin').checked;
  if (index === undefined) list.push(key);
  else list[index] = key;
  $('key-dialog').close(); changed(); render();
});
$('cancel-bulk-key').addEventListener('click', () => $('bulk-key-dialog').close());
$('bulk-key-dialog').addEventListener('close', () => { $('bulk-key-values').value = ''; importing = undefined; });
$('bulk-key-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const { list, gateway } = importing;
  const separator = $('bulk-key-commas').checked ? /[\r\n,，]+/ : /[\r\n]+/;
  const secrets = $('bulk-key-values').value.split(separator).map((value) => value.trim()).filter(Boolean);
  const notice = 'bulk-key-notice';
  if (!secrets.length) { notify(notice, '请粘贴要导入的密钥', 'error'); return; }
  const invalid = secrets.findIndex((secret) => secret.length > 4096 || !KEY_FORMAT.test(secret));
  if (invalid !== -1) {
    notify(notice, `第 ${invalid + 1} 枚密钥须为 1 到 4096 个无空格的 ASCII 字符`, 'error');
    return;
  }
  try {
    const additions = prepareBulkKeys(list, secrets.map((secret) => ({ secret, remark: '' })), gateway);
    if (!additions.length) { notify(notice, '这些密钥已在草稿中', 'error'); return; }
    list.push(...additions);
    showImported('bulk-key-dialog', additions.length, secrets.length - additions.length);
  } catch (error) {
    notify(notice, error.message, 'error');
  }
});

const exampleChannel = $('provider-example-channel');
for (const [id, name] of Object.entries(NAMES)) {
  const option = node('option', name);
  option.value = id;
  exampleChannel.append(option);
}

function renderProviderExample() {
  const { example, note, docs } = CHANNEL_REFERENCE[exampleChannel.value];
  $('provider-example-key').textContent = example;
  $('provider-example-note').textContent = note ?? '请填写此渠道签发的完整密钥。';
  const link = $('provider-example-docs');
  link.hidden = !docs;
  if (docs) link.href = docs;
}

exampleChannel.addEventListener('change', renderProviderExample);
$('import-channel-table').addEventListener('click', () => {
  notify('provider-import-notice', '');
  if (Object.hasOwn(NAMES, selected)) exampleChannel.value = selected;
  renderProviderExample();
  $('provider-import-dialog').showModal();
});
$('provider-import-file').addEventListener('change', syncActions);
$('cancel-provider-import').addEventListener('click', () => $('provider-import-dialog').close());
$('provider-import-dialog').addEventListener('close', () => {
  $('provider-import-file').value = '';
  $('provider-import-text').value = '';
  syncActions();
});
$('provider-import-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const file = $('provider-import-file').files?.[0];
  const text = $('provider-import-text').value.trim();
  const notice = 'provider-import-notice';
  if (!file && !text) { notify(notice, '请选择文件或粘贴表格', 'error'); return; }
  const extension = file?.name.split('.').at(-1).toLowerCase();
  if (file && !Object.hasOwn(IMPORT_FILE_TYPES, extension)) {
    notify(notice, '请选择 CSV、TSV 或 Excel 文件', 'error');
    return;
  }
  const type = file ? IMPORT_FILE_TYPES[extension] : 'text/plain';
  void update(async () => {
    notify(notice, '正在读取表格');
    const { entries } = await request('/import', 'POST', file ?? text, { type });
    if (!$('provider-import-dialog').open) return;
    const groups = new Map();
    for (const entry of entries) {
      if (!groups.has(entry.provider)) groups.set(entry.provider, []);
      groups.get(entry.provider).push(entry);
    }
    const planned = [];
    let added = 0;
    for (const channel of config.channels) {
      const rows = groups.get(channel.id);
      if (!rows) continue;
      const keys = prepareBulkKeys(channel.keys, rows);
      planned.push({ list: channel.keys, keys });
      added += keys.length;
    }
    if (!added) { notify(notice, '这些密钥已在草稿中', 'error'); return; }
    for (const { list, keys } of planned) list.push(...keys);
    showImported('provider-import-dialog', added, entries.length - added);
  }, notice);
});

const themeSelectors = document.querySelectorAll('[data-theme-select]');
const systemTheme = window.matchMedia('(prefers-color-scheme: dark)');
let theme = getStoredValue('localStorage', THEME_KEY);
if (theme !== 'light' && theme !== 'dark') theme = 'system';
function applyTheme() {
  const automaticTheme = systemTheme.matches ? 'dark' : 'light';
  document.documentElement.dataset.theme = theme === 'system' ? automaticTheme : theme;
  for (const select of themeSelectors) select.value = theme;
}
for (const select of themeSelectors) {
  select.addEventListener('change', () => {
    theme = select.value;
    setStoredValue('localStorage', THEME_KEY, theme);
    applyTheme();
  });
}
systemTheme.addEventListener('change', applyTheme);
applyTheme();

adminToken = getStoredValue('sessionStorage', SESSION_KEY);
if (adminToken) void enterWorkspace();
