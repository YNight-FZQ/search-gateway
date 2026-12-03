<script lang="ts">
  import type { ImportedKey, GatewayKey } from '../../api/types';
  import { getWorkspace } from '../../layout/workspace-state.svelte';
  import { importNotice, listKeys, prepareBulkKeys } from '../keys/keys';
  import { CHANNEL_REFERENCE } from '../../../../../shared/channel-reference.js';

  const types: Record<string, string> = {
    csv: 'text/csv',
    tsv: 'text/tab-separated-values',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  };
  const workspace = getWorkspace();
  const { view } = workspace;
  const providers = Object.entries(CHANNEL_REFERENCE);
  let dialog = $state<HTMLDialogElement>();
  let fileInput = $state<HTMLInputElement>();
  let file = $state<File>();
  let text = $state('');
  let notice = $state('');
  let error = $state(false);
  let exampleId = $state(providers[0][0]);
  let example = $derived(CHANNEL_REFERENCE[exampleId]);

  export function open(selected?: string) {
    notify('');
    if (selected && Object.hasOwn(CHANNEL_REFERENCE, selected)) exampleId = selected;
    dialog?.showModal();
  }

  function notify(message: string, failed = false) {
    notice = message;
    error = failed;
  }

  function clear() {
    if (fileInput) fileInput.value = '';
    file = undefined;
    text = '';
  }

  function submit(event: SubmitEvent) {
    event.preventDefault();
    const body = file ?? text.trim();
    if (!body) { notify('请选择文件或粘贴表格', true); return; }
    const type = file ? types[file.name.split('.').at(-1)?.toLowerCase() ?? ''] : 'text/plain';
    if (!type) { notify('请选择 CSV、TSV 或 Excel 文件', true); return; }
    void workspace.run(async () => {
      notify('正在读取表格');
      const { entries } = await workspace.request<{ entries: ImportedKey[] }>('/import', { method: 'POST', upload: { body, type } });
      if (!dialog?.open) return;
      const groups = new Map<string, ImportedKey[]>();
      for (const entry of entries) {
        let group = groups.get(entry.provider);
        if (!group) { group = []; groups.set(entry.provider, group); }
        group.push(entry);
      }
      const planned: { id: string; keys: GatewayKey[] }[] = [];
      let added = 0;
      for (const channel of view.config.channels) {
        const rows = groups.get(channel.id);
        if (!rows) continue;
        const keys = prepareBulkKeys(channel.keys, rows);
        planned.push({ id: channel.id, keys });
        added += keys.length;
      }
      if (!added) { notify('这些密钥已在草稿中', true); return; }
      workspace.change((config) => {
        for (const { id, keys } of planned) listKeys(config, id).push(...keys);
      });
      dialog.close();
      workspace.report(importNotice(added, entries.length - added), 'success');
    }, (message) => notify(message, true));
  }
</script>

<dialog class="import-table-dialog" aria-labelledby="provider-import-title" bind:this={dialog} onclose={clear}
  oncancel={(event) => { if (view.busy) event.preventDefault(); }}>
  <form method="dialog" onsubmit={submit}>
    <h2 id="provider-import-title">导入渠道密钥表格</h2>
    <p class="hint" id="provider-import-help">每行填写提供商、密钥、备注。备注可选。Excel 读取第一张工作表。</p>
    <div class="actions template-downloads">
      <a class="button-link" href={import.meta.env.BASE_URL + 'templates/channel-keys.xlsx'} download>下载 Excel 模板</a>
      <a class="button-link" href={import.meta.env.BASE_URL + 'templates/channel-keys.csv'} download>下载 CSV 模板</a>
    </div>
    <p class="hint">Excel 模板可下拉选择提供商。CSV 模板可直接填写三列。</p>
    <details class="provider-examples">
      <summary>查看渠道密钥示例</summary>
      <label for="provider-example-channel" class="field">提供商</label>
      <span class="select-control">
        <select id="provider-example-channel" bind:value={exampleId}>
          {#each providers as [id, reference] (id)}<option value={id}>{reference.name}</option>{/each}
        </select>
      </span>
      <div class="provider-example" role="status">
        <code>{example.example}</code>
        <p class="hint">{example.note ?? '请填写此渠道签发的完整密钥。'}</p>
      </div>
      {#if example.docs}
        <a class="provider-docs" href={example.docs} target="_blank" rel="noreferrer">查看获取密钥的说明</a>
      {/if}
    </details>
    <label for="provider-import-file" class="field">选择 CSV 或 Excel 文件</label>
    <input id="provider-import-file" type="file" accept=".csv,.tsv,.xls,.xlsx" aria-describedby="provider-import-help"
      disabled={view.busy} bind:this={fileInput} onchange={(event) => file = event.currentTarget.files?.[0]}>
    <label for="provider-import-text" class="field">或粘贴表格</label>
    <textarea id="provider-import-text" rows="5" placeholder="提供商,密钥,备注&#10;Tavily,〈你的密钥〉,备用"
      autocomplete="off" autocapitalize="off" spellcheck="false" aria-describedby="provider-import-help"
      disabled={view.busy || !!file} bind:value={text}></textarea>
    <p class="notice" class:error role="status">{notice}</p>
    <div class="actions dialog-actions">
      <button type="button" disabled={view.busy} onclick={() => dialog?.close()}>取消</button>
      <button type="submit" class="primary" disabled={view.busy}>应用到草稿</button>
    </div>
  </form>
</dialog>
