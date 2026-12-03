<script lang="ts">
  import { errorMessage } from '../../api/client';
  import { getWorkspace } from '../../layout/workspace-state.svelte';
  import { channelName } from '../../shared/format';
  import { importNotice, KEY_FORMAT, listKeys, prepareBulkKeys } from './keys';

  let { channelId }: { channelId?: string } = $props();
  const workspace = getWorkspace();
  let dialog = $state<HTMLDialogElement>();
  let values = $state('');
  let commas = $state(false);
  let error = $state('');

  export function open() {
    values = '';
    commas = false;
    error = '';
    dialog?.showModal();
  }

  function submit(event: SubmitEvent) {
    event.preventDefault();
    const separator = commas ? /[\r\n,，]+/ : /[\r\n]+/;
    const secrets = values.split(separator).map((value) => value.trim()).filter(Boolean);
    if (!secrets.length) { error = '请粘贴要导入的密钥'; return; }
    const invalid = secrets.findIndex((value) => value.length > 4096 || !KEY_FORMAT.test(value));
    if (invalid !== -1) {
      error = '第 ' + (invalid + 1) + ' 枚密钥须为 1 到 4096 个无空格的 ASCII 字符';
      return;
    }
    try {
      const additions = prepareBulkKeys(listKeys(workspace.view.config, channelId), secrets.map((secret) => ({ secret, remark: '' })), !channelId);
      if (!additions.length) { error = '这些密钥已在草稿中'; return; }
      workspace.change((config) => listKeys(config, channelId).push(...additions));
      dialog?.close();
      workspace.report(importNotice(additions.length, secrets.length - additions.length), 'success');
    } catch (failure) { error = errorMessage(failure); }
  }
</script>

<dialog aria-labelledby="bulk-key-title" bind:this={dialog} onclose={() => values = ''}>
  <form method="dialog" onsubmit={submit}>
    <h2 id="bulk-key-title">{channelId ? '批量导入 ' + channelName(channelId) + ' 密钥' : '批量导入网关密钥'}</h2>
    <label for="bulk-key-values" class="field">完整密钥</label>
    <textarea id="bulk-key-values" rows="8" placeholder="每行粘贴一枚密钥" autocomplete="off"
      autocapitalize="off" spellcheck="false" required bind:value={values}></textarea>
    <label class="check-label"><input type="checkbox" bind:checked={commas}> 同时按中文或英文逗号分隔</label>
    <p class="notice error" role="status">{error}</p>
    <div class="actions dialog-actions">
      <button type="button" onclick={() => dialog?.close()}>取消</button>
      <button type="submit" class="primary">应用到草稿</button>
    </div>
  </form>
</dialog>
