<script lang="ts">
  import { onMount } from 'svelte';
  import { getWorkspace } from '../../layout/workspace-state.svelte';
  import { logTime, outcomes, providerName, routeName } from './format';
  import LogDetails from './LogDetails.svelte';
  import type { LogPage } from './types';

  const { view, request, handleError } = getWorkspace();
  const routes = [
    '/v1/chat/completions', '/v1/responses', '/v1/messages', '/v1/models', '/v1/mcp',
    '/v1/search', '/v1/fetch', '/v1/tools/search', '/v1/tools/fetch', '/v1/alpha/search',
    '/coding/v1/search', '/coding/v1/fetch', 'new_api_forward', 'new_api_websocket', 'unmatched',
  ];
  const blankFilters = () => ({ from: '', to: '', route: '', provider: '', outcome: '', status: '', request_id: '' });
  type Filters = ReturnType<typeof blankFilters>;

  let filters = $state(blankFilters());
  let applied = blankFilters();
  let cursors = $state<(number | null)[]>([null]);
  let page = $state<LogPage>();
  let loading = $state(false);
  let errorMessage = $state('');
  let details = $state<ReturnType<typeof LogDetails>>();

  async function load(selected: Filters, navigation: (number | null)[]) {
    if (loading) return;
    loading = true;
    errorMessage = '';
    try {
      const params = new URLSearchParams();
      for (const [name, value] of Object.entries(selected)) {
        if (!value.trim()) continue;
        params.set(name, name === 'from' || name === 'to' ? String(new Date(value).getTime()) : value.trim());
      }
      const before = navigation.at(-1);
      if (before) params.set('before', String(before));
      page = await request<LogPage>('/logs?' + params);
      applied = selected;
      cursors = navigation;
    } catch (error) { handleError(error, (message) => errorMessage = message); }
    finally { loading = false; }
  }

  function reset() {
    filters = blankFilters();
    void load({ ...filters }, [null]);
  }

  function next() {
    if (page?.nextCursor) void load(applied, [...cursors, page.nextCursor]);
  }

  onMount(() => { void load(applied, [null]); });
</script>

<section class="panel logs-panel" aria-label="请求日志列表" aria-busy={loading}>
  {#if page?.enabled === false}
    <p class="logs-notice notice" role="status">请求日志已关闭。可以用部署环境中的 ACCESS_LOG 和 REQUEST_LOG_RETENTION_DAYS 开启。</p>
  {:else}
    <form class="filters" onsubmit={(event) => { event.preventDefault(); void load({ ...filters }, [null]); }}>
      <label><span class="control-label">开始时间</span><input type="datetime-local" bind:value={filters.from} /></label>
      <label><span class="control-label">结束时间</span><input type="datetime-local" bind:value={filters.to} /></label>
      <label>
        <span class="control-label">接口</span>
        <input type="text" list="log-routes" placeholder="全部接口" bind:value={filters.route} maxlength="128" />
        <datalist id="log-routes">
          {#each routes as route (route)}<option value={route} label={routeName(route)}></option>{/each}
        </datalist>
      </label>
      <label>
        <span class="control-label">渠道</span>
        <span class="select-control"><select bind:value={filters.provider}>
          <option value="">全部渠道</option>
          <option value="direct">直接抓取</option>
          {#each view.config.channels as { id } (id)}<option value={id}>{providerName(id)}</option>{/each}
        </select></span>
      </label>
      <label>
        <span class="control-label">结果</span>
        <span class="select-control"><select bind:value={filters.outcome}>
          <option value="">全部结果</option>
          <option value="success">成功</option>
          <option value="error">失败</option>
          <option value="aborted">已中断</option>
        </select></span>
      </label>
      <label>
        <span class="control-label">HTTP 状态码</span>
        <input type="text" inputmode="numeric" pattern="[1-5][0-9][0-9]" placeholder="全部状态码"
          bind:value={filters.status} maxlength="3" />
      </label>
      <label class="request-filter">
        <span class="control-label">请求 ID</span>
        <input type="text" placeholder="填入完整的请求 ID" bind:value={filters.request_id} maxlength="36" />
      </label>
      <div class="actions filter-actions">
        <button class="primary" type="submit" disabled={loading}>筛选</button>
        <button type="button" onclick={reset} disabled={loading}>重置</button>
        <button type="button" onclick={() => void load(applied, [null])} disabled={loading}>刷新日志</button>
      </div>
    </form>
    <p class="logs-notice notice" class:error={!!errorMessage} role="status">
      {#if errorMessage}{errorMessage}
      {:else if loading}正在读取请求日志…
      {:else if page}
        保留最近 {page.retentionDays} 天的日志。{page.bodyEnabled ? '' : '新请求的正文预览已关闭。'}
        {#if page.dropped} 本次运行有 {page.dropped} 条记录未能保存。{/if}
      {/if}
    </p>
    {#if page?.items.length}
      <div class="table-scroll">
        <table aria-label="匹配的请求">
          <thead><tr><th>完成时间</th><th>接口</th><th>结果</th><th>耗时</th><th>渠道</th><th>请求 ID</th><th>详情</th></tr></thead>
          <tbody>
            {#each page.items as item (item.request_id)}
              {@const status = item.error_status_code ?? item.status_code}
              <tr>
                <td>{logTime(item.time_ms)}</td>
                <td>{item.method} {routeName(item.route)}</td>
                <td>
                  <span class="badge" class:live={item.outcome === 'success'} class:paused={item.outcome !== 'success'}>
                    {outcomes[item.outcome]}{status === null ? '' : ' · ' + status}
                  </span>
                </td>
                <td>{item.duration_ms} 毫秒</td>
                <td>{item.providers.map(providerName).join('、') || '—'}</td>
                <td><code>{item.request_id}</code></td>
                <td><button type="button" onclick={() => details?.open(item.request_id)}>{item.has_preview ? '查看正文' : '查看详情'}</button></td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
      <div class="actions pagination" aria-label="日志分页">
        <button type="button" disabled={loading || cursors.length < 2} onclick={() => void load(applied, cursors.slice(0, -1))}>上一页</button>
        <span class="notice">第 {cursors.length} 页</span>
        <button type="button" disabled={loading || !page.nextCursor} onclick={next}>下一页</button>
      </div>
    {:else if page && !loading && !errorMessage}
      <p class="logs-notice empty">没有符合条件的请求。</p>
      {#if cursors.length > 1}
        <div class="actions pagination">
          <button type="button" onclick={() => void load(applied, cursors.slice(0, -1))}>上一页</button>
        </div>
      {/if}
    {/if}
  {/if}
</section>
<LogDetails bind:this={details} />

<style>
  .logs-panel { margin-top: 16px; }
  .filters {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 170px), 1fr));
    gap: 14px; padding: 16px 20px; border-bottom: 1px solid var(--line);
  }
  label { display: grid; align-content: start; min-width: 0; gap: 6px; }
  input[type="datetime-local"] {
    width: 100%; min-width: 0; min-height: 43px; border: 1px solid var(--input-line); border-radius: 7px;
    padding: 8px; color: var(--ink); background: var(--surface); font-size: 13px;
  }
  .select-control select { min-height: 43px; }
  .request-filter { grid-column: span 2; }
  .filter-actions { grid-column: 1 / -1; }
  .logs-notice { padding: 10px 20px; }
  .logs-notice:empty { display: none; }
  .pagination { justify-content: flex-end; padding: 10px 20px; }
  td button { white-space: nowrap; }
  @media (max-width: 600px) { .request-filter { grid-column: 1 / -1; } }
</style>
