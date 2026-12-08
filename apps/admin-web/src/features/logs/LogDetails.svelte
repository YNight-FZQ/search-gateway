<script lang="ts">
  import { getWorkspace } from '../../layout/workspace-state.svelte';
  import { numbers } from '../../shared/format';
  import { logTime, outcomes, providerName, routeName } from './format';
  import type { BodyPreview, LogDetail, LogEvent } from './types';

  const { request, handleError } = getWorkspace();
  const eventNames: Record<string, string> = {
    'upstream.response': 'New API 响应头', 'upstream.stream_retry': '改用流式重试',
    'model.first_event': '首个模型流事件', 'model.tool_call': '模型调用网页工具', 'web.tool': '网页工具执行',
    'provider.attempt': '尝试渠道', 'provider.fallback': '切换渠道', 'provider.key_skipped': '跳过冷却中的密钥',
    'fetch.fallback': '改用渠道提取网页', 'mcp.tool': 'MCP 工具执行',
  };
  const authorizations: Record<string, string> = { new_api: '交由 New API 校验', accepted: '网关已放行', rejected: '网关已拒绝' };
  const operations: Record<string, string> = { search: '搜索', fetch: '抓取', extract: '提取正文' };
  const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit',
    fractionalSecondDigits: 3, hourCycle: 'h23' });

  let dialog = $state<HTMLDialogElement>();
  let detail = $state<LogDetail>();
  let errorMessage = $state('');
  let version = 0;

  export async function open(id: string) {
    const current = ++version;
    detail = undefined;
    errorMessage = '';
    dialog?.showModal();
    try {
      const result = await request<LogDetail>('/logs/' + encodeURIComponent(id));
      if (current === version) detail = result;
    } catch (error) {
      if (current === version) handleError(error, (message) => errorMessage = message);
    }
  }

  function close() {
    version++;
    detail = undefined;
    errorMessage = '';
  }

  function previewText(preview: BodyPreview) {
    if (preview.format === 'json' && !preview.truncated) {
      try { return JSON.stringify(JSON.parse(preview.text), null, 2); } catch { /* 显示原预览。 */ }
    }
    return preview.text;
  }

  function eventNotes(event: LogEvent) {
    const notes = [];
    if (event.operation) notes.push(operations[event.operation] ?? event.operation);
    if (event.model_round !== undefined) notes.push('模型第 ' + event.model_round + ' 回合');
    if (event.key_slot !== undefined) notes.push('密钥 #' + event.key_slot);
    if (event.attempt !== undefined) notes.push('第 ' + event.attempt + ' 次尝试');
    if (event.upstream_stream !== undefined) notes.push(event.upstream_stream ? '上游流式' : '上游普通响应');
    if (event.result_count !== undefined) notes.push(event.result_count + ' 条结果');
    if (event.item_count !== undefined) notes.push('操作 ' + event.item_count + ' 项');
    if (event.failed_count) notes.push('失败 ' + event.failed_count + ' 项');
    if (event.cooldown_ms) notes.push('冷却 ' + numbers.format(event.cooldown_ms / 1000) + ' 秒');
    if (event.format) notes.push(event.format);
    if (event.truncated) notes.push('结果已截断');
    return notes.join(' · ');
  }
</script>

{#snippet body(title: string, preview: BodyPreview)}
  <details class="test-exchange" open>
    <summary>{title} · {preview.format === 'markdown' ? 'Markdown' : 'JSON'}{preview.truncated ? ' · 已截断' : ''}</summary>
    <pre>{previewText(preview)}</pre>
  </details>
{/snippet}

<dialog class="test-dialog" aria-labelledby="request-log-title" bind:this={dialog} onclose={close}>
  <header class="detail-header">
    <h2 id="request-log-title">请求详情</h2>
    <form method="dialog"><button type="submit">关闭</button></form>
  </header>
  {#if detail}
    <dl class="summary">
      <div><dt>请求 ID</dt><dd><code>{detail.request_id}</code></dd></div>
      <div><dt>接口</dt><dd>{detail.method} {routeName(detail.route)}</dd></div>
      <div><dt>完成时间</dt><dd>{logTime(detail.time_ms)}</dd></div>
      <div><dt>结果</dt><dd>{outcomes[detail.outcome]}</dd></div>
      <div><dt>HTTP 状态码</dt><dd>{detail.status_code ?? '—'}</dd></div>
      {#if detail.error_status_code !== null}<div><dt>实际错误状态码</dt><dd>{detail.error_status_code}</dd></div>{/if}
      <div><dt>总耗时</dt><dd>{detail.duration_ms} 毫秒</dd></div>
      {#if detail.authorization}<div><dt>鉴权</dt><dd>{authorizations[detail.authorization] ?? detail.authorization}</dd></div>{/if}
      {#if detail.streaming !== null}<div><dt>响应模式</dt><dd>{detail.streaming ? '流式' : '普通'}</dd></div>{/if}
      {#if detail.request_bytes !== null}
        <div>
          <dt>请求体大小</dt>
          <dd>{numbers.format(detail.request_bytes)} 字节
            {#if detail.decoded_request_bytes !== null}（解压后 {numbers.format(detail.decoded_request_bytes)} 字节）{/if}
          </dd>
        </div>
      {/if}
      {#if detail.client_ip}<div><dt>客户端 IP</dt><dd>{detail.client_ip}</dd></div>{/if}
      {#if detail.error_code}<div><dt>错误码</dt><dd><code>{detail.error_code}</code></dd></div>{/if}
      {#if detail.system_error_code}<div><dt>系统错误码</dt><dd><code>{detail.system_error_code}</code></dd></div>{/if}
    </dl>
    {#if detail.events.length}
      <h3>处理过程</h3>
      <div class="table-scroll">
        <table aria-label="请求内部事件">
          <thead><tr><th>时间</th><th>事件</th><th>渠道</th><th>结果</th><th>耗时</th></tr></thead>
          <tbody>
            {#each detail.events as event}
              <tr>
                <td>{time.format(event.time_ms)}</td>
                <td>{eventNames[event.event] ?? event.event}<small>{eventNotes(event)}</small></td>
                <td>{event.provider ? providerName(event.provider) : '—'}{event.next_provider ? ' → ' + providerName(event.next_provider) : ''}</td>
                <td>
                  {event.outcome ? outcomes[event.outcome] ?? event.outcome : '—'}
                  {#if event.status_code !== undefined} · {event.status_code}{/if}
                  {#if event.upstream_status_code !== undefined && event.upstream_status_code !== event.status_code}
                    <small>上游 {event.upstream_status_code}</small>
                  {/if}
                  {#if event.error_code}<small><code>{event.error_code}</code></small>{/if}
                  {#if event.system_error_code}<small><code>{event.system_error_code}</code></small>{/if}
                </td>
                <td>{event.duration_ms === undefined ? '—' : event.duration_ms + ' 毫秒'}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
      {#if detail.events_truncated}<p class="notice">处理过程只显示前 64 个事件。</p>{/if}
    {/if}
    {#if detail.requestPreview}{@render body('请求正文预览', detail.requestPreview)}{/if}
    {#if detail.responsePreview}{@render body('响应正文预览', detail.responsePreview)}{/if}
  {:else}
    <p class="notice" class:error={!!errorMessage} role="status">{errorMessage || '正在读取请求详情…'}</p>
  {/if}
</dialog>

<style>
  dialog { max-height: calc(100dvh - 28px); overscroll-behavior: contain; }
  .detail-header { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
  .detail-header h2 { font-size: 20px; }
  .summary {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 190px), 1fr));
    margin: 14px 0; padding: 10px 12px; gap: 8px 14px; border-radius: 7px; background: var(--canvas);
  }
  .summary div { min-width: 0; font-size: 13px; }
  dt { color: var(--muted); font-size: 12px; }
  dd { margin: 3px 0 0; overflow-wrap: anywhere; }
  h3 { margin-top: 13px; font-size: 14px; }
  .table-scroll { margin-bottom: 12px; }
  small { display: block; margin-top: 3px; color: var(--muted); }
  small:empty { display: none; }
</style>
