<script lang="ts">
  import { tick } from 'svelte';
  import type { Notice } from '../../api/types';
  import ThemePicker from '../../layout/ThemePicker.svelte';
  import type { Theme } from '../../layout/theme';

  let { theme, changeTheme, notice, busy, onSubmit }: {
    theme: Theme;
    changeTheme: (value: Theme) => void;
    notice: Notice;
    busy: boolean;
    onSubmit: (key: string) => Promise<void>;
  } = $props();
  let secret = $state('');
  let input = $state<HTMLInputElement>();

  $effect(() => {
    if (!busy) input?.focus();
  });

  function submit(event: SubmitEvent) {
    event.preventDefault();
    const key = secret.trim();
    secret = '';
    if (key && !busy) void onSubmit(key);
    else void tick().then(() => input?.focus());
  }
</script>

<main class="sign-in">
  <div class="login-card">
    <div class="login-header">
      <div class="brand"><span class="brand-mark" aria-hidden="true"></span> 搜索网关</div>
      <ThemePicker value={theme} onchange={changeTheme} />
    </div>
    <h1>登录管理后台</h1>
    <form method="post" onsubmit={submit}>
      <label class="field" for="admin-key">管理员密钥</label>
      <input id="admin-key" type="password" autocomplete="off" autocapitalize="off" spellcheck="false"
        required disabled={busy} bind:this={input} bind:value={secret}>
      <p id="login-notice" class="notice" class:error={notice.kind === 'error'} role="status">{notice.text}</p>
      <button class="primary" type="submit" disabled={busy}>登录</button>
    </form>
  </div>
</main>
