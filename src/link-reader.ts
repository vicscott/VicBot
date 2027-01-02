import { bodyContent } from './content-images';
import { retryRead, networkFailure } from './engine/retry-read';
import { execFile } from 'node:child_process';
import { accessSync, constants, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { assertPublicUrl, readCapped, htmlToText, type FetchDeps, type FetchedPage } from './retrieval';

const run = promisify(execFile);
export const acquisitionFailed = '获取失败';
interface Options extends Pick<FetchDeps, 'lookup' | 'timeoutMs' | 'maxBytes'> {
  active?: () => boolean;
  signal?: AbortSignal;
  read?: typeof agentReach;
  onRetry?: (reason: string, retry: number) => void;
  htmlOnly?: boolean;
  wechatFigures?: boolean;
  proxyEnv?: NodeJS.ProcessEnv;
  proxyRequest?: (url: string, init: RequestInit & { proxy: string }) => Promise<Response>;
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

// Public permalinks only. Platform-specific account readers keep their own authorization.
function officialContent(url: URL): boolean {
  if (url.protocol !== 'https:' || url.port || url.username || url.password || !publicParameters(url)) return false;
  const path = url.pathname;
  if (url.hostname === 'mp.weixin.qq.com') {
    return /^\/s\/[\w-]+$/.test(path) || (path === '/s' && ['__biz','mid','idx','sn'].every(k => url.searchParams.has(k)));
  }
  if (url.search) return false;
  switch (url.hostname) {
    case 'news.qq.com': return /^\/rain\/a\/[\w-]+$/.test(path);
    case 'www.douyin.com': case 'douyin.com': return /^\/(video|note)\/\d+\/?$/.test(path);
    case 'x.com': case 'twitter.com': return /^\/(?:\w+|i\/web)\/status\/\d+\/?$/.test(path);
    case 'reddit.com': case 'www.reddit.com': return /^\/(?:r\/\w+\/)?comments\/[a-z0-9]+(?:\/[\w-]+)?\/?$/i.test(path);
    case 'www.xiaohongshu.com': case 'xiaohongshu.com': case 'www.rednote.com': case 'rednote.com':
      return /^\/(?:explore|discovery\/item)\/[a-f0-9]+\/?$/i.test(path);
    default: return false;
  }
}

function configuredProxy(url: URL, env: NodeJS.ProcessEnv): string | null {
  const proxy = (env.HTTPS_PROXY ?? env.https_proxy ?? '').trim();
  const excluded = (env.NO_PROXY ?? env.no_proxy ?? '').toLowerCase().split(',').some(entry => {
    const host = entry.trim().replace(/:443$/, '').replace(/^\*?\./, '');
    return host === '*' || url.hostname === host || url.hostname.endsWith('.' + host);
  });
  return !excluded && /^https?:\/\/[^\s/?@#]+$/i.test(proxy) && URL.canParse(proxy) ? proxy : null;
}

// CONNECT carries the exact hostname. Do not fall back to a local socket or follow redirects.
async function proxyArticle(url: URL, proxy: string, opts: Options, base: FetchedPage, live: () => boolean): Promise<FetchedPage> {
  const stop = (reason: string) => ({ ...base, blocked: true, error: `获取失败（${reason}）` });
  const timeout = AbortSignal.timeout(Math.min(opts.timeoutMs ?? 15000, 20000));
  const signal = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
  const limit = Math.min(opts.maxBytes ?? 1000000, 2000000);
  url.hash = '';
  try {
    const response = await (opts.proxyRequest ?? fetch)(url.href, { proxy, redirect: 'manual', credentials: 'omit', signal });
    const contentType = response.headers.get('content-type') ?? '';
    if (!response.ok || response.redirected || !/^text\/html\b/i.test(contentType)) {
      await response.body?.cancel();
      return stop(response.redirected || Math.floor(response.status / 100) === 3 ? '地址安全检查未通过，代理读取遇到跳转' : `代理未返回文章网页，HTTP ${response.status}`);
    }
    const { text: html, bytes } = await readCapped(response, limit + 1);
    if (!live() || signal.aborted) return stop('读取已中止');
    if (bytes > limit) return stop('网页超过读取大小限制');
    const text = htmlToText(html);
    if (!readableBody(text)) return stop('代理返回的网页没有可核实的正文，可能需要在原平台验证');
    return { ...base, finalUrl: url.href, status: response.status, html, text, bytes, contentType, error: null };
  } catch (err) { return stop(timeout.aborted ? '代理读取超时' : networkFailure(err) ?? '代理连接或安全传输失败，请检查 HTTPS 代理'); }
}

// Only an ordinary reader failure permits the caller's own authorized Ego-Lite
// fallback. Policy denials and expired requests stop both transports.
export async function readLink(raw: string, opts: Options = {}): Promise<FetchedPage> {
  const active = () => !opts.signal?.aborted && (opts.active?.() ?? true);
  let retries = 0;
  const result = await retryRead(() => readOnce(raw, opts), {
    active, error: page => page.error,
    onRetry(reason, retry) { retries = retry; opts.onRetry?.(reason, retry); },
  });
  return retries && result.error ? { ...result, error: `${result.error}（已自动重试 ${retries} 次）` } : result;
}

async function readOnce(raw: string, opts: Options): Promise<FetchedPage> {
  const base: FetchedPage = { url: raw, finalUrl: null, bytes: 0, text: null, status: null, contentType: null, error: acquisitionFailed, blocked: false };
  const live = () => !opts.signal?.aborted && (opts.active?.() ?? true);
  if (!live()) return { ...base, blocked: true };
  // Apply the same protected-address policy before selecting either transport.
  let url: URL;
  try { url = await assertPublicUrl(raw, opts.lookup); }
  catch (err) {
    const reason = /cannot resolve|did not resolve|DNS lookup/.test((err as Error).message) ? '，域名解析失败，请检查网络或 DNS'
      : /private|local hostname/.test((err as Error).message) ? '，目标为本机、局域网或受保护的 IP' : '';
    return { ...base, blocked: true, error: `获取失败（地址安全检查未通过${reason}）` };
  }
  url.hash = '';
  if (!live()) return { ...base, blocked: true };
  if (!publicParameters(url)) return base;
  if (officialContent(url)) {
    const proxy = configuredProxy(url, opts.proxyEnv ?? process.env);
    if (proxy && opts.htmlOnly) return { ...base, blocked: true };
    if (proxy) return proxyArticle(url, proxy, opts, base, live);
    // A text-only reader discards body figures. Only the public article tool needs the original HTML.
    if ((opts.wechatFigures || opts.htmlOnly) && url.hostname === 'mp.weixin.qq.com') {
      const limit = Math.min(opts.maxBytes ?? 1000000, 2000000);
      const timeout = AbortSignal.timeout(Math.min(opts.timeoutMs ?? 8000, 15000));
      try {
        const response = await fetch(url.href, { redirect: 'error', credentials: 'omit',
          headers: { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'accept-language': 'zh-CN,zh;q=0.9,en;q=0.7', 'user-agent': 'Mozilla/5.0 (compatible; VicBot/1.6; +https://vicbot.dpdns.org/)' },
          signal: opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout });
        if (response.ok && /^text\/html\b/i.test(response.headers.get('content-type') ?? '')) {
          const { text: html, bytes } = await readCapped(response, limit);
          // A large script bundle may follow the complete article. Never accept a cut-off body.
          const body = bodyContent(html, true);
          if (body && live()) {
            return { ...base, finalUrl: url.href, status: response.status, html, bytes, text: htmlToText(body), contentType: 'text/html', error: null };
          }
        } else {
          await response.body?.cancel();
          if (opts.htmlOnly) return { ...base, error: `HTTP ${response.status}` };
        }
      } catch (err) {
        if (opts.htmlOnly) return { ...base, error: timeout.aborted ? '读取超时' : networkFailure(err) ?? acquisitionFailed };
      }
      if (!live()) return { ...base, blocked: true };
    }
  }
  if (opts.htmlOnly) return base;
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
  } catch (err) {
    const reason = networkFailure(err) ?? ((err as {killed?: boolean})?.killed && live() ? '读取超时' : null);
    return { ...base, blocked: !live(), error: reason ? `获取失败（${reason}）` : base.error };
  }
}

// The article parser expects HTML. Escape all returned markup, including image
// tags, so reader text cannot cause extra downloads or inject metadata.
export function readerMarkup(page: FetchedPage): string | null {
  if (page.html) return page.html;
  if (!page.reader || !page.text) return null;
  const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return `<title>${escape(page.title ?? '')}</title><article><p>${escape(page.text).replace(/\n+/g, '</p><p>')}</p></article>`;
}
