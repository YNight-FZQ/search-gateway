<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { Channel, GatewayKey } from '../../api/types';
  import { getWorkspace } from '../../layout/workspace-state.svelte';
  import { writeClipboard } from '../../shared/clipboard';
  import { dateTime, maskedKey } from '../../shared/format';
  import BulkImport from './BulkImport.svelte';
  import KeyEditor from './KeyEditor.svelte';
  import { listKeys } from './keys';

  let { channel, test, extra }: {
    channel?: Channel;
    test?: (key: GatewayKey | null) => void;
    extra?: Snippet;
  } = $props();
  const workspace = getWorkspace();
  const { view, request } = workspace;
  let list = $derived(channel?.keys ?? view.config.gatewayKeys);
  let editor = $state<ReturnType<typeof KeyEditor>>();
  let bulk = $state<ReturnType<typeof BulkImport>>();

  function copy(key: GatewayKey) {
    const provider = channel?.id;
    void workspace.run(async () => {
      const secret = key.secret ? Promise.resolve(key.secret)
        : request<{ secret: string }>('/copy-key', { method: 'POST', json: { channel: provider, keyId: key.id } })
          .then((data) => data.secret);
      await writeClipboard(secret);
      workspace.report('密钥已复制', 'success');
    });
  }

  function keyStatus(key: GatewayKey) {
    if (!key.enabled) return { label: '已停用', kind: '' };
    return key.cooldownUntil && !key.secret
      ? { label: '冷却中', kind: 'paused' } : { label: '已启用', kind: 'live' };
  }
</script>

<div class={channel ? 'section-heading' : 'panel-heading'}>
  {#if channel}
    <h3>渠道密钥</h3>
  {:else}
    <div><h2 id="keys-heading">客户端访问密钥</h2><p>用于模型、独立搜索接口和 MCP 客户端。</p></div>
  {/if}
  <div class="actions">
    {#if channel?.keyless && test}
      <button type="button" disabled={view.busy} onclick={() => test?.(null)}>测试免密钥接口</button>
    {/if}
    <button type="button" disabled={view.busy} onclick={() => bulk?.open()}>批量导入</button>
    <button type="button" class:primary={!!channel} disabled={view.busy} onclick={() => editor?.open()}>
      {channel ? '添加渠道密钥' : '添加网关密钥'}
    </button>
    {@render extra?.()}
  </div>
</div>

<div class="key-list">
  {#each list as key, index (key.id ?? key)}
    {@const status = keyStatus(key)}
    <div class="key-row">
      <div class="key-meta">
        <strong>{key.label || (channel ? '密钥 ' : '客户端密钥 ') + (index + 1)}</strong>
        <span class="masked">{maskedKey(key)}</span>
        {#if key.secret}<small>待保存</small>{/if}
        {#if key.remark}<small class="key-remark">{key.remark}</small>{/if}
        {#if channel && key.lastStatus != null && !key.secret}
          <small>最近请求 {typeof key.lastStatus === 'number' ? 'HTTP ' + key.lastStatus : key.lastStatus}
            {key.lastAttemptAt ? ' · ' + dateTime(key.lastAttemptAt) : ''}</small>
        {/if}
        {#if channel && key.cooldownUntil && !key.secret}<small>冷却至 {dateTime(key.cooldownUntil)}</small>{/if}
        {#if !channel && key.mcpOnly}<small>MCP 专用</small>{/if}
        {#if !channel && key.usageAdmin}<small>可查看渠道额度</small>{/if}
      </div>
      <div class="actions">
        <span class={['badge', status.kind]}>{status.label}</span>
        {#if channel || key.secret}
          <button type="button" disabled={view.busy} onclick={() => copy(key)}>复制密钥</button>
        {/if}
        {#if channel && test}
          <button type="button" disabled={view.busy || !key.id || !!key.secret} onclick={() => test?.(key)}>测试</button>
        {/if}
        <button type="button" disabled={view.busy} onclick={() => editor?.open(index)}>编辑</button>
        <button type="button" class="danger" disabled={view.busy}
          onclick={() => workspace.change((config) => listKeys(config, channel?.id).splice(index, 1))}>删除</button>
      </div>
    </div>
  {:else}
    <p class="empty">{channel ? '还没有渠道密钥' : '还没有网关密钥'}</p>
  {/each}
</div>

<KeyEditor bind:this={editor} channelId={channel?.id} />
<BulkImport bind:this={bulk} channelId={channel?.id} />
