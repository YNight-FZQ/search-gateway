<script lang="ts">
  import type { ChannelTest, TestExchange } from '../../api/types';

  let dialog = $state<HTMLDialogElement>();
  let summary = $state('');
  let result = $state<ChannelTest>();
  let primary = $derived(result?.exchanges.find(({ request }) => request.body?.includes('"tools/call"'))
    ?? result?.exchanges.find(({ response }) => !response || response.status >= 400) ?? result?.exchanges[0]);

  export function open(message: string, data: ChannelTest) {
    summary = message;
    result = data;
    dialog?.showModal();
  }

  function exchangeText(firstLine: string, record: TestExchange['request'] | NonNullable<TestExchange['response']>) {
    const lines = [firstLine, ...Object.entries(record.headers).map(([name, value]) => name + ': ' + value)];
    if (record.body) lines.push('', record.body);
    if (record.truncated) lines.push('', '正文仅显示已读取的预览。');
    return lines.join('\n');
  }
</script>

<dialog class="test-dialog" aria-labelledby="test-title" bind:this={dialog} onclose={() => result = undefined}>
  <h2 id="test-title">渠道测试详情</h2>
  <p class="notice" class:success={result?.ok} class:error={result?.ok === false} role="status">{summary}</p>
  {#each result?.exchanges ?? [] as exchange, index}
    {@const status = exchange.response ? 'HTTP ' + exchange.response.status : '未收到响应'}
    <details class="test-exchange" open={exchange === primary}>
      <summary>第 {index + 1} 次请求 {status}</summary>
      <h3>发送给渠道</h3>
      <pre>{exchangeText(exchange.request.method + ' ' + exchange.request.url, exchange.request)}</pre>
      <h3>渠道返回</h3>
      <pre>{exchange.response ? exchangeText(status, exchange.response) : status}</pre>
    </details>
  {/each}
  <form method="dialog" class="actions dialog-actions">
    <button type="submit">关闭</button>
  </form>
</dialog>
