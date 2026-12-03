<script lang="ts">
  import { onMount } from 'svelte';
  import { adminRequest, errorMessage } from './api/client';
  import type { Configuration, Notice } from './api/types';
  import Login from './features/login/Login.svelte';
  import { initialTheme, saveTheme, type Theme } from './layout/theme';
  import { readStorage, writeStorage } from './shared/storage';

  const SESSION_KEY = 'search-gateway.admin-session';
  const systemTheme = window.matchMedia('(prefers-color-scheme: dark)');
  let theme = $state<Theme>(initialTheme());
  let session = $state.raw<{ token: string; config: Configuration }>();
  let Workspace = $state<typeof import('./layout/Workspace.svelte').default>();
  let busy = $state(false);
  let notice = $state<Notice>({ text: '' });

  function applyTheme() {
    document.documentElement.dataset.theme = theme === 'system' ? (systemTheme.matches ? 'dark' : 'light') : theme;
  }

  function changeTheme(value: Theme) {
    theme = value;
    saveTheme(value);
    applyTheme();
  }

  function endSession(message = '') {
    session = undefined;
    writeStorage('sessionStorage', SESSION_KEY, '');
    notice = { text: message, kind: message ? 'error' : undefined };
  }

  async function enter(key = '', token = '') {
    if (busy) return;
    busy = true;
    notice = { text: key ? '正在验证密钥' : '正在恢复登录' };
    try {
      if (key) token = (await adminRequest<{ token: string }>(key, '/session', { method: 'POST' })).token;
      const [config, view] = await Promise.all([
        adminRequest<Configuration>(token, '/config'),
        import('./layout/Workspace.svelte'),
      ]);
      writeStorage('sessionStorage', SESSION_KEY, token);
      Workspace = view.default;
      session = { token, config };
    } catch (error) {
      endSession(errorMessage(error));
    } finally {
      busy = false;
    }
  }

  function signOut(token: string) {
    endSession();
    void adminRequest(token, '/session', { method: 'DELETE' }).catch(() => {});
  }

  applyTheme();
  onMount(() => {
    systemTheme.addEventListener('change', applyTheme);
    const token = readStorage('sessionStorage', SESSION_KEY);
    if (token) void enter('', token);
    return () => systemTheme.removeEventListener('change', applyTheme);
  });
</script>

{#if session && Workspace}
  <Workspace initial={session.config} token={session.token} {theme} {changeTheme}
    onExpired={endSession} onSignOut={() => signOut(session?.token ?? '')} />
{:else}
  <Login {theme} {changeTheme} {notice} {busy} onSubmit={enter} />
{/if}
