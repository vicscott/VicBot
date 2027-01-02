// Only callers that know the operation is a side-effect-free read may opt in.
export function networkFailure(error: unknown): string | null {
  const e = error as { name?: string; code?: string; message?: string; cause?: {code?: string} };
  const text = typeof error === 'string' ? error : [e?.name,e?.code,e?.cause?.code,e?.message].join(' ');
  if (/abort|cancel|denied|permission|revoked|unauthorized|certificate|verification|验证码|验证|权限|中止|跳转|受保护|HTTP (?:4\d\d|501)\b/i.test(text)) return null;
  if (/\b(?:EAI_AGAIN|ENOTFOUND)\b|域名解析失败|DNS lookup timed out/i.test(text)) return '域名解析失败';
  if (/\b(?:ETIMEDOUT|TimeoutError|timeout|timed out|UND_ERR_CONNECT_TIMEOUT)\b|读取超时|网络超时|连接超时/i.test(text)) return '网络超时';
  if (/\b(?:ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EPIPE)\b|connection reset|连接中断/i.test(text)) return '连接中断';
  return text.match(/\bHTTP (?:502|503|504)\b/i)?.[0] ?? null;
}

export async function retryRead<T>(read: () => Promise<T>, options: {
  active: () => boolean;
  error?: (value: T) => unknown;
  onRetry?: (reason: string, retry: number) => void;
}) {
  for (let attempt = 0; ; attempt++) {
    if (attempt) {
      await Bun.sleep(attempt === 1 ? 250 : 1000);
      if (!options.active()) throw Error('Read authorization changed');
    }
    let value: T;
    try { value = await read(); }
    catch (err) {
      const reason = networkFailure(err);
      if (!reason || attempt >= 2 || !options.active()) throw err;
      options.onRetry?.(reason, attempt + 1);
      continue;
    }
    const reason = networkFailure(options.error?.(value));
    if (!reason || attempt >= 2 || !options.active()) return value;
    options.onRetry?.(reason, attempt + 1);
  }
}
