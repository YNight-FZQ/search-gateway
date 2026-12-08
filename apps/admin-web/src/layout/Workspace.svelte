<script lang="ts">
  import { untrack } from 'svelte';
  import type { Configuration } from '../api/types';
  import Channels from '../features/channels/Channels.svelte';
  import TableImport from '../features/channels/TableImport.svelte';
  import RuntimeStatus from '../features/runtime/RuntimeStatus.svelte';
  import ThemePicker from './ThemePicker.svelte';
  import type { Theme } from './theme';
  import { createWorkspace, setWorkspace } from './workspace-state.svelte';

  let { initial, token, theme, changeTheme, onExpired, onSignOut }: {
    initial: Configuration;
    token: string;
    theme: Theme;
    changeTheme: (value: Theme) => void;
    onExpired: (message: string) => void;
    onSignOut: () => void;
  } = $props();

  const workspace = untrack(() => createWorkspace(initial, token, onExpired));
  setWorkspace(workspace);
  const { view, reload, save, refreshQuotas } = workspace;
  const panes = {
    channels: { title: '搜索渠道', caption: '按列表顺序尝试已启用的渠道。' },
    quotas: { title: '渠道额度', caption: '查看各渠道每枚密钥的额度。账户或订阅额度可能由多枚密钥共享。' },
    keys: { title: '网关密钥', caption: '启停或撤销密钥后，保存即应用到新的请求。' },
    logs: { title: '请求日志', caption: '按请求查看处理结果、渠道调用和可用的正文预览。' },
  };
  const paneNames = Object.keys(panes) as (keyof typeof panes)[];
  let pane = $state<keyof typeof panes>('channels');
  let selected = $state('');
  let channel = $derived(view.config.channels.find((entry) => entry.id === selected) ?? view.config.channels[0]);
  let quotaFilter = $state('');
  let importer = $state<ReturnType<typeof TableImport>>();

  function navigate(target: keyof typeof panes) {
    pane = target;
    if (pane === 'quotas' && !view.quotas) refreshQuotas();
  }

  function signOut() {
    if (!view.dirty || window.confirm('放弃待保存的修改并退出？')) onSignOut();
  }
</script>

<div class="workspace">
  <aside class="sidebar">
    <div class="brand"><span class="brand-mark" aria-hidden="true"></span> 搜索网关</div>
    <nav aria-label="管理菜单">
      {#each paneNames as name (name)}
        <button type="button" class="nav-button" aria-current={pane === name ? 'page' : undefined}
          disabled={view.busy} onclick={() => navigate(name)}>{panes[name].title}</button>
      {/each}
    </nav>
    <div class="sidebar-footer">
      <ThemePicker value={theme} onchange={changeTheme} />
      <button type="button" class="nav-button sign-out" disabled={view.busy} onclick={signOut}>退出登录</button>
    </div>
  </aside>

  <main class="main-content">
    <header class="toolbar">
      <div><h1>{panes[pane].title}</h1><p>{panes[pane].caption}</p></div>
      {#if pane !== 'logs'}
        <div class="actions">
          {#if pane === 'channels'}
            <button type="button" disabled={view.busy} onclick={() => importer?.open(channel?.id)}>表格导入</button>
          {/if}
          <button type="button" disabled={view.busy} onclick={reload}>重新加载</button>
          {#if pane === 'quotas'}
            <button type="button" disabled={view.busy || view.dirty} onclick={refreshQuotas}>刷新额度</button>
          {/if}
          <button id="save" type="button" class="primary" disabled={view.busy || !view.dirty} onclick={save}>保存配置</button>
        </div>
      {/if}
    </header>
    {#if pane !== 'logs' || view.dirty}
      <p class="notice main-notice" class:error={view.notice.kind === 'error'}
        class:success={view.notice.kind === 'success'} role="status">{pane === 'logs' ? '有待保存的配置' : view.notice.text}</p>
    {/if}

    <RuntimeStatus hidden={pane !== 'channels'} />
    {#if pane === 'channels' && channel}
      <Channels {channel} onSelect={(id) => selected = id} />
    {:else if pane === 'quotas'}
      {#await import('../features/quotas/Quotas.svelte') then { default: Quotas }}
        <Quotas bind:channelFilter={quotaFilter} />
      {:catch}
        <p class="notice error" role="status">无法加载渠道额度页面，请刷新后重试。</p>
      {/await}
    {:else if pane === 'keys'}
      {#await import('../features/keys/GatewayKeys.svelte') then { default: GatewayKeys }}
        <GatewayKeys />
      {:catch}
        <p class="notice error" role="status">无法加载网关密钥页面，请刷新后重试。</p>
      {/await}
    {:else if pane === 'logs'}
      {#await import('../features/logs/RequestLogs.svelte') then { default: RequestLogs }}
        <RequestLogs />
      {:catch}
        <p class="notice error" role="status">无法加载请求日志页面，请刷新后重试。</p>
      {/await}
    {/if}
  </main>
</div>
<TableImport bind:this={importer} />
