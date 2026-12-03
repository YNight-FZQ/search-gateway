<script lang="ts">
  import type { Channel, ChannelTest, GatewayKey } from '../../api/types';
  import { getWorkspace } from '../../layout/workspace-state.svelte';
  import { channelName, channelStatus } from '../../shared/format';
  import KeyManager from '../keys/KeyManager.svelte';
  import TestDetails from './TestDetails.svelte';

  let { channel, onSelect }: { channel: Channel; onSelect: (id: string) => void } = $props();
  const workspace = getWorkspace();
  const { view } = workspace;
  let index = $derived(view.config.channels.findIndex(({ id }) => id === channel.id));
  let configured = $derived(view.config.channels.filter((entry) => channelStatus(entry).kind === 'live').length);
  let details = $state<ReturnType<typeof TestDetails>>();

  function move(distance: number) {
    const destination = index + distance;
    if (destination < 0 || destination >= view.config.channels.length) return;
    workspace.change(({ channels }) => {
      const [entry] = channels.splice(index, 1);
      channels.splice(destination, 0, entry);
    });
  }

  function update(values: Partial<Pick<Channel, 'enabled' | 'keyless' | 'baseUrl'>>) {
    workspace.change(({ channels }) => Object.assign(channels[index], values));
  }

  function test(key: GatewayKey | null) {
    if (view.dirty) {
      workspace.report('请先保存配置，再测试密钥', 'error');
      return;
    }
    void workspace.run(async () => {
      const label = channelName(channel.id) + ' ' + (key?.label || (key ? '密钥' : '免密钥'));
      workspace.report('正在测试 ' + label);
      const result = await workspace.request<ChannelTest>('/test', { method: 'POST', json: { channel: channel.id, keyId: key?.id } });
      const summary = result.ok ? label + ' 测试成功，返回 ' + result.results + ' 条结果，用时 ' + result.elapsedMs + ' 毫秒'
        : label + ' 测试失败（HTTP ' + result.status + '）。' + result.message;
      workspace.report(summary, result.ok ? 'success' : 'error');
      details?.open(summary, result);
    });
  }
</script>

<section class="channels-view" aria-label="搜索渠道管理">
  <section class="panel channel-list-panel" aria-labelledby="channels-heading">
    <div class="list-header"><h2 id="channels-heading">渠道顺序</h2><span>已启用 {configured}</span></div>
    <ul class="channel-list">
      {#each view.config.channels as entry (entry.id)}
        {@const status = channelStatus(entry)}
        <li>
          <button type="button" class="channel-button" disabled={view.busy} aria-current={entry.id === channel.id ? 'true' : undefined}
            onclick={() => onSelect(entry.id)}>
            <strong>{channelName(entry.id)}</strong><span class={['badge', status.kind]}>{status.label}</span>
          </button>
        </li>
      {/each}
    </ul>
  </section>
  <section class="panel" aria-label="渠道详情">
    <div class="panel-heading">
      <div><h2>{channelName(channel.id)}</h2><p>搜索优先级 {index + 1}</p></div>
      <div class="actions">
        <label class="check-label">
          <input type="checkbox" disabled={view.busy} checked={channel.enabled}
            onchange={(event) => update({ enabled: event.currentTarget.checked })}> 启用渠道
        </label>
        <button type="button" disabled={view.busy || index === 0} onclick={() => move(-1)}>上移</button>
        <button type="button" disabled={view.busy || index === view.config.channels.length - 1} onclick={() => move(1)}>下移</button>
      </div>
    </div>

    {#if channel.hasBaseUrl || channel.allowsKeyless}
      <div class="channel-options">
        {#if channel.hasBaseUrl}
          <label for="channel-address" class="field">渠道接口地址</label>
          <input id="channel-address" type="url" placeholder="https://search.example.org" value={channel.baseUrl} disabled={view.busy}
            oninput={(event) => update({ baseUrl: event.currentTarget.value })}>
        {/if}
        {#if channel.allowsKeyless}
          <label class="check-label">
            <input type="checkbox" disabled={view.busy} checked={channel.keyless}
              onchange={(event) => update({ keyless: event.currentTarget.checked })}> 没有启用的密钥时使用免密钥搜索
          </label>
        {/if}
      </div>
    {/if}
    <KeyManager {channel} {test} />
  </section>
</section>
<TestDetails bind:this={details} />
