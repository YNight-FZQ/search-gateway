export class ClipboardError extends Error {
  constructor() {
    super('无法写入浏览器剪贴板');
  }
}

function waitForCopy(result: Promise<boolean>) {
  let timer: number;
  const timeout = new Promise<boolean>((resolve) => { timer = window.setTimeout(() => resolve(false), 1000); });
  return Promise.race([result, timeout]).finally(() => window.clearTimeout(timer));
}

export async function writeClipboard(loadText: Promise<string>) {
  if (navigator.clipboard?.write && typeof ClipboardItem === 'function') {
    const content = loadText.then((value) => new Blob([value], { type: 'text/plain' }));
    try {
      // 在点击事件内提交剪贴板写入，等正文可用之后再开始计算超时。
      const write = navigator.clipboard.write([new ClipboardItem({ 'text/plain': content })]).then(() => true, () => false);
      await loadText;
      if (await waitForCopy(write)) return;
    } catch { void content.catch(() => {}); }
  }
  const value = await loadText;
  if (navigator.clipboard?.writeText) {
    try {
      if (await waitForCopy(navigator.clipboard.writeText(value).then(() => true, () => false))) return;
    } catch {}
  }
  const focus = document.activeElement;
  const input = document.createElement('textarea');
  input.className = 'clipboard-input';
  input.readOnly = true;
  input.tabIndex = -1;
  input.value = value;
  (document.querySelector('dialog[open]') ?? document.body).append(input);
  input.focus();
  input.select();
  try {
    if (document.execCommand('copy')) return;
  } catch {
    // 浏览器拒绝兼容复制时，由调用方提示下一步。
  } finally {
    input.value = '';
    input.remove();
    if (focus instanceof HTMLElement) focus.focus();
  }
  throw new ClipboardError();
}
