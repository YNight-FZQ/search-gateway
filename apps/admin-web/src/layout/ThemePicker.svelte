<script lang="ts">
  import type { Theme } from './theme';

  let { value, onchange }: { value: Theme; onchange: (value: Theme) => void } = $props();
</script>

<span class="select-control">
  <select aria-label="界面主题" {value} onchange={(event) => onchange(event.currentTarget.value as Theme)}>
    <option value="system">跟随系统</option>
    <option value="light">浅色模式</option>
    <option value="dark">深色模式</option>
  </select>
</span>
