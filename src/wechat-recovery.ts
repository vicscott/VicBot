import type { Task } from './types';

export function failedWechatRead(task: Task): boolean {
  return task.meta.articleReading === '1' && task.meta.actorDevice?.startsWith('wecom-kf:') === true &&
    task.meta.readingSourceKind === 'wechat-article' && task.meta.readingStage === 'failed' &&
    !task.meta.previewRowId && (task.status === 'blocked' || task.status === 'failed');
}

export function wechatRecovery(task: Task): string {
  if (!failedWechatRead(task)) return '';
  const reason = task.meta.readingError || task.statusReason || '';
  const hint = /地址安全检查未通过/.test(reason) && !/代理|域名解析失败/.test(reason)
    ? '读取在地址检查时停止，未取得正文。请检查网络、DNS 和代理设置。'
    : /verification notice|验证|登录/.test(reason) ? '请先在微信中确认文章能否正常打开。' : '';
  return `\n${hint}可以回复「现在再试试」或粘贴正文。指定这篇请回复「重试阅读 #${task.id}」。`;
}
