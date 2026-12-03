<script lang="ts">
  import type { RuntimeStatus } from '../../api/types';
  import { getWorkspace } from '../../layout/workspace-state.svelte';
  import { channelName, dateTime, numbers } from '../../shared/format';

  let { hidden }: { hidden: boolean } = $props();
  const workspace = getWorkspace();
  let report = $state<RuntimeStatus>();
  let status = $derived(report?.upstream.lastStatus);

  function refresh() {
    void workspace.run(async () => {
      report = await workspace.request<RuntimeStatus>('/runtime');
    });
  }
</script>

<details class="panel runtime-panel" {hidden} ontoggle={(event) => { if (event.currentTarget.open) refresh(); }}>
  <summary>运行状态</summary>
  <div class="panel-heading">
    <div>
      <p role="status">
        {#if report && status}
          New API 最近响应 {typeof status === 'number' ? 'HTTP ' + status : status}，等待响应头 {numbers.format(report.upstream.lastMs)} 毫秒
        {:else}
          {report ? 'New API 暂无请求' : '暂无统计'}
        {/if}
      </p>
      {#if report}
        <p>{report.streamFirstEvent.count
          ? '最近一次联网对话首个流事件用时 ' + numbers.format(report.streamFirstEvent.lastMs) + ' 毫秒'
          : '暂无联网流式对话'}</p>
      {/if}
    </div>
    <button type="button" disabled={workspace.view.busy} onclick={refresh}>刷新状态</button>
  </div>
  <div class="table-scroll">
    <table aria-label="搜索渠道运行统计">
      <thead><tr>
        <th scope="col">渠道</th><th scope="col">尝试次数</th><th scope="col">超时率</th>
        <th scope="col">额度或限流错误</th><th scope="col">转至下一渠道</th><th scope="col">最近成功</th>
      </tr></thead>
      <tbody>
        {#each report?.channels ?? [] as channel (channel.provider)}
          <tr>
            <th scope="row">{channelName(channel.provider)}</th>
            <td>{numbers.format(channel.attempts)}</td>
            <td>{channel.attempts ? numbers.format(channel.timeouts / channel.attempts * 100) + '%' : '暂无'}</td>
            <td>{numbers.format(channel.quotaErrors)}</td>
            <td>{numbers.format(channel.fallbacks)}</td>
            <td>{channel.lastSuccessAt ? dateTime(channel.lastSuccessAt) : '暂无'}</td>
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
  <p class="hint runtime-since">{report ? '统计起始时间 ' + dateTime(report.startedAt) : ''}</p>
</details>
