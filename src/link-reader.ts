import { execFile } from 'node:child_process';
import { accessSync, constants, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { assertPublicUrl, type FetchDeps, type FetchedPage } from './retrieval';

const run = promisify(execFile);
export const acquisitionFailed = '获取失败';
interface Options extends Pick<FetchDeps, 'lookup' | 'timeoutMs' | 'maxBytes'> {
  active?: () => boolean;
  signal?: AbortSignal;
  read?: typeof agentReach;
}

export function agentReachBinary(): string | null {
  const executable = (path: string) => {
    try { accessSync(path, constants.X_OK); return statSync(path).isFile(); }
    catch { return false; }
  };
  const explicit = process.env.VICBOT_AGENT_REACH?.trim();
  if (explicit) return Bun.which(explicit) ?? (executable(explicit) ? explicit : null);
  const fromPath = Bun.which('agent-reach');
  if (fromPath) return fromPath;
  const local = join(homedir(), '.local', 'bin', 'agent-reach');
  return executable(local) ? local : null;
}

// The web channel consumes a public URL only. Do not inherit cookies, provider
// credentials, user config, proxies, or the caller's working directory.
async function agentReach(url: string, timeout: number, maxBytes: number, signal?: AbortSignal): Promise<unknown> {
  const command = agentReachBinary();
  if (!command) throw Error(acquisitionFailed);
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'vicbot-read-'));
  try {
    const { stdout } = await run(command, ['web', 'read', url, '--timeout', String(timeout / 1000)], {
      cwd: home, env: { HOME: home, LANG: 'en_US.UTF-8', PATH: '/usr/bin:/bin' },
      timeout, signal, killSignal: 'SIGKILL', maxBuffer: maxBytes + 65536, encoding: 'utf8',
    });
    return JSON.parse(stdout);
  } finally { rmSync(home, { recursive: true, force: true }); }
}

export function readableBody(text: string, title = '') {
  return text.trim().length >= 80 && !/(?:^|\n)\s*(?:#+\s*)?(?:just a moment|access denied|robot check|attention required!|verify (?:that )?you are human|sign in to continue|please enable javascript and cookies|captcha|请先登录|登录后(?:即可|才能)?(?:查看|阅读)|请完成验证|请在微信客户端打开链接|(?:当前)?环境异常|参数错误|访问过于频繁|该内容已被发布者删除|此内容因违规无法查看)/imu.test(`${title}\n${text.slice(0, 800)}`);
}

function publicParameters(url: URL) {
  const allowed = url.hostname === 'mp.weixin.qq.com' ? /^(?:__biz|mid|idx|sn)$/ :
    /^(?:www\.)?youtube\.com$/.test(url.hostname) ? /^v$/ : /^(?:id|page|p|doi|article|item|v)$/;
  return [...url.searchParams].every(([key, value]) => allowed.test(key) && /^[\w.=/+-]{1,150}$/.test(value));
}

// Only an ordinary reader failure permits the caller's own authorized Ego-Lite
// fallback. Policy denials and expired requests stop both transports.
export async function readLink(raw: string, opts: Options = {}): Promise<FetchedPage> {
  const base: FetchedPage = { url: raw, finalUrl: null, bytes: 0, text: null, status: null, contentType: null, error: acquisitionFailed, blocked: false };
  const live = () => !opts.signal?.aborted && (opts.active?.() ?? true);
  let url: URL;
  try { url = await assertPublicUrl(raw, opts.lookup); }
  catch { return { ...base, blocked: true, error: '获取失败（地址安全检查未通过）' }; }
  url.hash = '';
  if (!live()) return { ...base, blocked: true };
  if (!publicParameters(url)) return base;
  const limit = Math.min(opts.maxBytes ?? 1000000, 2000000);
  try {
    const result = await (opts.read ?? agentReach)(url.href, Math.min(opts.timeoutMs ?? 12000, 20000), limit, opts.signal);
    if (!live()) return { ...base, blocked: true };
    const data = result as { ok?: boolean; action?: string; channel?: string; items?: unknown[] };
    if (data?.ok !== true || data.action !== 'read' || data.channel !== 'web' || !Array.isArray(data.items) || data.items.length !== 1) return base;
    const item = data.items[0] as { text?: string; title?: string; url?: string };
    const title = typeof item?.title === 'string' ? item.title.slice(0, 500) : '';
    if (!item?.url || new URL(item.url).href !== url.href || typeof item.text !== 'string' || !readableBody(item.text, title)) return base;
    const bytes = Buffer.byteLength(item.text);
    if (bytes > limit) return base;
    return { ...base, reader: 'agent-reach', finalUrl: url.href, error: null, title, text: item.text, bytes, contentType: 'text/markdown' };
  } catch { return { ...base, blocked: !live() }; }
}

// The article parser expects HTML. Escape all returned markup, including image
// tags, so reader text cannot cause extra downloads or inject metadata.
export function readerMarkup(page: FetchedPage): string | null {
  if (page.html) return page.html;
  if (!page.reader || !page.text) return null;
  const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return `<title>${escape(page.title ?? '')}</title><article><p>${escape(page.text).replace(/\n+/g, '</p><p>')}</p></article>`;
}
