<script lang="ts">
  import { getWorkspace } from '../../layout/workspace-state.svelte';
  import KeyManager from './KeyManager.svelte';
  import McpCopy from './McpCopy.svelte';

  const { view } = getWorkspace();
  let copy = $state<ReturnType<typeof McpCopy>>();
</script>

<section class="panel keys-view" aria-labelledby="keys-heading">
  <KeyManager>
    {#snippet extra()}
      <button type="button" class="primary" disabled={view.busy} onclick={() => copy?.open()}>复制 MCP 配置</button>
    {/snippet}
  </KeyManager>
</section>
<McpCopy bind:this={copy} />
