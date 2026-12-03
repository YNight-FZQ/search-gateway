<script lang="ts">
  import type { Channel, GatewayKey } from '../../api/types';
  import { getWorkspace } from '../../layout/workspace-state.svelte';
  import { channelName, dateTime, maskedKey } from '../../shared/format';
  import { missingQuota, quotaStatus, quotaWindow, sourceNames } from './quota-format';

  let { channelFilter = $bindable('') }: { channelFilter: string } = $props();
  const { view } = getWorkspace();
  let channels = $derived(view.config.channels.filter(({ id }) => !channelFilter || id === channelFilter));
  let records = $derived(new Map(view.quotas?.channels.flatMap(({ quotas }) => quotas.map(({ keyId, quota }) => [keyId, quota]))));
</script>

{#snippet row(channel: Channel, key: GatewayKey | null, anonymous: boolean)}
  {@const status = quotaStatus(channel, key, anonymous)}
  {@const quota = key?.id ? records.get(key.id) : undefined}
  {@const source = view.quotas?.sources[channel.id]}
  <tr>
    <th scope="row">{channelName(channel.id)}</th>
    <td>
      <div class="key-meta">
        <strong>{key ? key.label || '待保存密钥' : anonymous ? '免密钥' : '未配置密钥'}</strong>
        {#if key}
          <span class="masked">{maskedKey(key)}</span>
          {#if key.remark}<small class="key-remark">{key.remark}</small>{/if}
        {/if}
      </div>
    </td>
    <td><span class={['badge', status.kind]}>{status.label}</span></td>
    <td>
      {#each quota?.windows ?? [] as window}
        {@const display = quotaWindow(window)}
        <div class="quota-window">
          <strong>{display.scope}</strong>
          <span>{display.metrics}</span>
          {#if window.remaining != null && Number.isFinite(window.remaining) && window.limit && window.limit > 0}
            <progress value={Math.min(window.remaining, window.limit)} max={window.limit}
              aria-label={display.scope + '剩余额度'} data-empty={window.remaining === 0 ? '' : undefined}></progress>
          {/if}
        </div>
      {:else}
        <span class="hint">{missingQuota(channel, key, anonymous, view.dirty, !!view.quotas, source)}</span>
      {/each}
    </td>
    <td>
      {quota?.observed_at ? dateTime(quota.observed_at) : '—'}
      {#if quota && source}<small class="hint quota-source">{sourceNames[source]}</small>{/if}
    </td>
  </tr>
{/snippet}

<section class="panel" aria-label="渠道额度明细">
  <div class="panel-heading">
    <div class="actions">
      <label for="quota-channel" class="control-label">筛选渠道</label>
      <span class="select-control">
        <select id="quota-channel" bind:value={channelFilter}>
          <option value="">全部渠道</option>
          {#each view.config.channels as { id } (id)}<option value={id}>{channelName(id)}</option>{/each}
        </select>
      </span>
    </div>
    <p class="hint">{view.quotas ? '读取于 ' + dateTime(view.quotas.readAt) : ''}</p>
  </div>
  <div class="table-scroll">
    <table class="quota-table" aria-label="搜索渠道和密钥额度">
      <thead><tr>
        <th scope="col">渠道</th><th scope="col">密钥</th><th scope="col">状态</th>
        <th scope="col">额度明细</th><th scope="col">数据时间</th>
      </tr></thead>
      <tbody>
        {#each channels as channel (channel.id)}
          {#each channel.keys as key (key.id ?? key)}{@render row(channel, key, false)}{/each}
          {#if channel.keyless || !channel.keys.length}{@render row(channel, null, channel.keyless)}{/if}
        {/each}
      </tbody>
    </table>
  </div>
</section>
