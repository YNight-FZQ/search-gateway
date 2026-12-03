<script lang="ts">
  import { AdminError } from '../../api/client';
  import type { McpExport, Notice } from '../../api/types';
  import { getWorkspace } from '../../layout/workspace-state.svelte';
  import { ClipboardError, writeClipboard } from '../../shared/clipboard';

  const workspace = getWorkspace();
  const { view } = workspace;
  let dialog = $state<HTMLDialogElement>();
  let selection = $state('');
  let retryId = $state('');
  let original = $state('');
  let manual = $state('');
  let notice = $state<Notice>({ text: '' });
  let enabled = $derived(view.config.mcp.enabled);
  let url = $derived(new URL(view.config.mcp.path, window.location.origin).href);
  let keys = $derived(view.config.gatewayKeys.filter((key) => key.enabled));
  let selected = $derived(keys.find((key) => key.id === selection));
  let needsOriginal = $derived(!!selected && (!selected.mcpCopyAvailable || retryId === selection));

  export function open() {
    if (view.dirty) { workspace.report('请先保存配置，再复制 MCP 配置', 'error'); return; }
    const first = keys.find((key) => key.mcpCopyAvailable) ?? keys[0];
    selection = first?.id ?? '';
    retryId = '';
    original = '';
    manual = '';
    notice = enabled ? { text: '' } : { text: '请在服务器设置 MCP_ENABLED=on 并重启网关。', kind: 'error' };
    dialog?.showModal();
    if (enabled && !selection) copyConfiguration();
  }

  function agentConfig(address: string, secret: string) {
    const json = JSON.stringify({ mcpServers: { 'search-gateway': {
      type: 'http', url: address, headers: { Authorization: 'Bearer ' + secret },
    } } }, null, 2);
    return ['请为当前 Agent 添加下面的远程 MCP 服务，使用 Streamable HTTP（流式 HTTP）传输。按当前客户端的格式写入本地配置，保留已有服务。保存后验证能列出 web_search 和 web_fetch。请在回复和日志中遮盖完整密钥。',
      '', '```json', json, '```'].join('\n');
  }

  function copyConfiguration() {
    if (view.dirty || !enabled) return;
    const keyId = selected?.id ?? null;
    const secret = needsOriginal ? original.trim() : '';
    const address = url;
    void workspace.run(async () => {
      manual = '';
      notice = { text: keyId ? '正在准备配置' : '正在创建 MCP 密钥' };
      const json = { revision: view.config.revision, keyId, ...(secret ? { secret } : {}) };
      const content = workspace.request<McpExport>('/mcp-config', { method: 'POST', json }).then((result) => {
        workspace.accept(result.config);
        selection = result.keyId;
        original = '';
        retryId = '';
        return agentConfig(address, result.secret);
      });
      try { await writeClipboard(content); }
      catch (error) {
        if (keyId && error instanceof AdminError && error.status === 422) retryId = keyId;
        if (error instanceof ClipboardError) manual = await content;
        throw error;
      }
      dialog?.close();
      workspace.report('MCP 配置已复制，可粘贴给 Agent', 'success');
    }, (text) => notice = { text, kind: 'error' });
  }
</script>

<dialog aria-labelledby="mcp-copy-title" bind:this={dialog} onclose={() => { original = ''; manual = ''; }}
  oncancel={(event) => { if (view.busy) event.preventDefault(); }}>
  <form method="dialog" onsubmit={(event) => { event.preventDefault(); copyConfiguration(); }}>
    <h2 id="mcp-copy-title">复制 MCP 配置</h2>
    {#if enabled}
      <p class="hint">复制内容包含当前网关地址、完整密钥和给 Agent 的配置说明。</p>
      <label for="mcp-copy-url" class="field">MCP 地址</label>
      <input id="mcp-copy-url" type="url" value={url} readonly>
      <label for="mcp-copy-key" class="field">使用的网关密钥</label>
      <span class="select-control mcp-key-select">
        <select id="mcp-copy-key" aria-describedby="mcp-copy-help" disabled={view.busy} bind:value={selection}
          onchange={() => { original = ''; manual = ''; notice = { text: '' }; }}>
          {#each keys as key (key.id)}<option value={key.id}>{key.label} {key.masked}</option>{/each}
          <option value="">创建一枚 MCP 专用密钥</option>
        </select>
      </span>
      <p id="mcp-copy-help" class="hint">
        {needsOriginal ? '请补填这枚密钥的原值。验证后会保存加密副本，供下次直接复制。'
          : selected ? '' : '新密钥会立即保存并启用，供 MCP 客户端使用。'}
      </p>
      {#if needsOriginal}
        <label for="mcp-copy-secret" class="field">完整密钥</label>
        <input id="mcp-copy-secret" type="password" maxlength="4096" autocomplete="off" autocapitalize="off"
          spellcheck="false" required disabled={view.busy} bind:value={original}>
      {/if}
    {/if}
    <p class="notice" class:error={notice.kind === 'error'} role="status">{notice.text}</p>
    {#if manual}
      <label for="mcp-copy-manual" class="field">选中下方配置，使用系统复制快捷键</label>
      <textarea id="mcp-copy-manual" rows="6" readonly value={manual}></textarea>
    {/if}
    <div class="actions dialog-actions">
      <button type="button" disabled={view.busy} onclick={() => dialog?.close()}>关闭</button>
      {#if enabled}
        <button type="submit" class="primary" disabled={view.busy}>{selected ? '复制配置' : '新建密钥并复制'}</button>
      {/if}
    </div>
  </form>
</dialog>
