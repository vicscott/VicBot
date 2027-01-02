// Install before feature modules run. The fallback cannot depend on the dialog or view that failed.
let failed = false;
function failure(reason: unknown) {
  if (failed) return;
  failed = true;
  const zh = document.documentElement.lang.startsWith('zh');
  const node = document.createElement('dialog');
  node.className = 'sheet';
  node.setAttribute('role', 'alertdialog');
  const body = document.createElement('div');
  body.className = 'sheet-body';
  const title = document.createElement('h2');
  title.id = 'startup-error';
  title.textContent = zh ? 'VicBot 页面加载失败' : 'VicBot could not start';
  node.setAttribute('aria-labelledby', title.id);
  const message = document.createElement('p');
  message.textContent = reason instanceof Error ? reason.message.slice(0, 200) : (zh ? '页面初始化时出现异常。' : 'Page initialization failed.');
  const retry = document.createElement('button');
  retry.className = 'btn primary';
  retry.style.minHeight = 'var(--vb-control-touch)';
  retry.textContent = zh ? '重新加载' : 'Reload';
  retry.onclick = () => location.reload();
  body.append(title, message, retry);
  node.append(body);
  node.oncancel = event => event.preventDefault();
  document.body.replaceChildren(node);
  node.showModal();
}
const onError = (event: ErrorEvent) => failure(event.error);
const onRejection = (event: PromiseRejectionEvent) => failure(event.reason);
window.addEventListener('error', onError);
window.addEventListener('unhandledrejection', onRejection);
export function mounted() {
  window.removeEventListener('error', onError);
  window.removeEventListener('unhandledrejection', onRejection);
}
