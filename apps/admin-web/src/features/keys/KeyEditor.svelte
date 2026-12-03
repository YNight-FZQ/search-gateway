<script lang="ts">
  import { getWorkspace } from '../../layout/workspace-state.svelte';
  import { maskedKey } from '../../shared/format';
  import { CHANNEL_REFERENCE } from '../../../../../shared/channel-reference.js';
  import { KEY_FORMAT, listKeys } from './keys';

  let { channelId }: { channelId?: string } = $props();
  const workspace = getWorkspace();
  const { view } = workspace;
  let dialog = $state<HTMLDialogElement>();
  let editing = $state<number>();
  let existing = $derived(editing === undefined ? undefined : listKeys(view.config, channelId)[editing]);
  let providerUrl = $derived(channelId ? CHANNEL_REFERENCE[channelId]?.keyUrl : undefined);
  let label = $state('');
  let secret = $state('');
  let remark = $state('');
  let enabled = $state(true);
  let usageAdmin = $state(false);
  let error = $state('');

  export function open(index?: number) {
    const key = index === undefined ? undefined : listKeys(view.config, channelId)[index];
    editing = index;
    label = key?.label ?? '';
    secret = '';
    remark = key?.remark ?? '';
    enabled = key?.enabled ?? true;
    usageAdmin = key?.usageAdmin ?? false;
    error = '';
    dialog?.showModal();
  }

  function submit(event: SubmitEvent) {
    event.preventDefault();
    const value = secret.trim();
    if (value && !KEY_FORMAT.test(value)) {
      error = '密钥只能使用无空格的 ASCII 字符';
      return;
    }
    const index = editing;
    if (index === undefined && !value) {
      error = '请填写完整密钥';
      return;
    }
    workspace.change((config) => {
      const list = listKeys(config, channelId);
      const previous = index === undefined ? undefined : list[index];
      const key = { ...previous, label: label.trim() || previous?.label || '新密钥', remark: remark.trim(), enabled };
      if (value) key.secret = value;
      if (!channelId) key.usageAdmin = usageAdmin;
      if (index === undefined) list.push(key);
      else list[index] = key;
    });
    dialog?.close();
  }
</script>

<dialog aria-labelledby="key-dialog-title" bind:this={dialog} onclose={() => secret = ''}>
  <form method="dialog" onsubmit={submit}>
    <h2 id="key-dialog-title">{existing ? '编辑密钥' : channelId ? '添加渠道密钥' : '添加网关密钥'}</h2>
    <label for="key-label" class="field">名称</label>
    <input id="key-label" type="text" maxlength="80" placeholder="例如 生产环境" bind:value={label}>
    <div class="field field-row">
      <label for="key-value">完整密钥</label>
      {#if providerUrl}
        <a class="provider-docs" href={providerUrl} target="_blank" rel="noreferrer">获取 API 密钥</a>
      {/if}
    </div>
    <input id="key-value" type="password" maxlength="4096" autocomplete="off" autocapitalize="off" spellcheck="false"
      required={!existing} placeholder={existing ? '留空保留现有密钥' : ''} bind:value={secret}>
    <p class="hint">{existing ? '当前密钥 ' + maskedKey(existing)
      : channelId && !providerUrl ? '访问令牌由实例管理员提供。' : '列表仅显示密钥末四位。'}</p>
    <label for="key-remark" class="field">备注（选填）</label>
    <textarea id="key-remark" rows="2" maxlength="500" bind:value={remark}></textarea>
    <label class="check-label"><input type="checkbox" bind:checked={enabled}> 启用密钥</label>
    {#if !channelId}
      <label class="check-label"><input type="checkbox" bind:checked={usageAdmin}> 可以通过 MCP 查看渠道额度</label>
    {/if}
    <p class="notice error" role="status">{error}</p>
    <div class="actions dialog-actions">
      <button type="button" onclick={() => dialog?.close()}>取消</button>
      <button type="submit" class="primary">应用到草稿</button>
    </div>
  </form>
</dialog>
