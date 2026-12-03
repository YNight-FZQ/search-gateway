import { createContext } from 'svelte';
import { AdminError, adminRequest, errorMessage, type WorkspaceRequest } from '../api/client';
import type { Configuration, Notice, QuotaSnapshot } from '../api/types';

function allKeys(config: Configuration) {
  return config.channels.flatMap((channel) => channel.keys).concat(config.gatewayKeys);
}

export function createWorkspace(initial: Configuration, token: string, onExpired: (message: string) => void) {
  const view = $state({
    config: initial,
    dirty: false,
    busy: false,
    notice: { text: '' } as Notice,
    quotas: null as QuotaSnapshot | null,
  });
  const request: WorkspaceRequest = (path, options) => adminRequest(token, path, options);

  function report(text: string, kind?: Notice['kind']) {
    view.notice = { text, kind };
  }

  function accept(config: Configuration) {
    view.config = config;
    view.dirty = false;
    view.quotas = null;
  }

  function change(edit: (draft: Configuration) => void) {
    edit(view.config);
    view.dirty = true;
    view.quotas = null;
    report('有待保存的修改');
  }

  function handleError(error: unknown, onError = (message: string) => report(message, 'error')) {
    if (error instanceof AdminError && error.status === 401) onExpired(error.message);
    else onError(errorMessage(error));
  }

  async function run(work: () => Promise<void>, onError?: (message: string) => void) {
    if (view.busy) return;
    view.busy = true;
    try { await work(); }
    catch (error) { handleError(error, onError); }
    finally { view.busy = false; }
  }

  function reload() {
    if (view.dirty && !window.confirm('放弃待保存的修改并重新加载？')) return;
    void run(async () => {
      accept(await request<Configuration>('/config'));
      report('已加载当前配置', 'success');
    });
  }

  function save() {
    if (!view.dirty) return;
    void run(async () => {
      const draft = allKeys(view.config);
      const imported = draft.filter((key) => key.imported).length;
      const saved = await request<Configuration>('/config', { method: 'PUT', json: view.config });
      accept(saved);
      const skipped = imported ? draft.length - allKeys(saved).length : 0;
      const importedText = imported ? '，导入 ' + (imported - skipped) + ' 枚密钥' : '';
      const skippedText = skipped ? '，跳过 ' + skipped + ' 枚重复密钥' : '';
      report('配置已保存并生效' + importedText + skippedText, 'success');
    });
  }

  function refreshQuotas() {
    if (view.dirty) return;
    void run(async () => {
      report('正在读取渠道额度');
      const result = await request<QuotaSnapshot>('/quotas');
      if (result.revision !== view.config.revision) throw new Error('配置已更新，请重新加载');
      view.quotas = result;
      const count = result.channels.flatMap(({ quotas }) => quotas).filter(({ keyId, quota }) => keyId && quota).length;
      report(count ? '已读取 ' + count + ' 枚密钥的额度数据' : '当前渠道暂无可读额度', count ? 'success' : undefined);
    });
  }

  return { view, request, report, accept, change, run, handleError, reload, save, refreshQuotas };
}

export const [getWorkspace, setWorkspace] = createContext<ReturnType<typeof createWorkspace>>();
