# 小红书笔记只读插件（`social/xhs-reader`）

这是一个只读来源插件：把一条小红书分享链接读成结构化笔记。它只负责**链接校验、Ego-Lite 导航、最终页面身份校验、笔记 DOM 提取和结构化返回**；收件路由、Library 入库、服务 API 和 UI 由宿主接线，插件本身不写库、不发消息、不下载媒体。

## 调用约定

```ts
import { readXhsNote } from "./social/xhs-reader";

const result = await readXhsNote("https://xhslink.com/a/bCdEfG");
```

```ts
type XhsReadResult = {
  status: "ok" | "partial" | "login-required" | "blocked" | "unavailable" | "invalid" | "timeout" | "error";
  url: string;                 // 规范地址，或无法建立安全身份时为 ""
  noteId?: string;
  title?: string;
  author?: string;
  body?: string;
  publishedAt?: string;
  tags?: string[];
  images?: string[];
  reason?: string;
};
```

- `url` 只会是 `https://www.xiaohongshu.com/explore/<noteId>`。短链令牌、`xsec_token`、`xsec_source` 等访问参数**不会**出现在返回值里。
- `body` 只来自当前笔记的正文节点；没有正文就不返回，不把标题、评论或推荐拼成正文。
- `images` 只保留小红书图片域上的地址，并去掉签名查询串；插件不下载图片。
- `tags` 来自笔记正文里的 `#话题[话题]#` 和正文下的标签节点，去重、限量。
- `reason` 是面向人的降级说明，不包含分享链接或签名参数。

可选的第二个参数只用于接线和测试注入：

```ts
const result = await readXhsNote(link, {
  run: async (program, timeoutMs) => syntheticEgoResult,
  timeoutMs: 45_000,
});
```

`run` 必须执行与 `ego-browser nodejs` 相同的程序并返回其 `VICRESULT` 对象；不传时使用 `src/browser-ego.ts` 中的 `egoBinary()` / `runEgo()`。`timeoutMs` 会被限制在 5–120 秒。

## 接受的地址

| 形态 | 例子 |
|---|---|
| 短链 | `https://xhslink.com/a/bCdEfG`、`https://xhslink.com/m/bCdEfG` |
| 短链的 http 形式 | `http://xhslink.com/a/bCdEfG`（导航时升级为 https） |
| explore | `https://www.xiaohongshu.com/explore/<id>` |
| discovery/item | `https://www.xiaohongshu.com/discovery/item/<id>` |
| item | `https://www.xiaohongshu.com/item/<id>` |

`<id>` 为 8–64 位字母数字。只接受 `xhslink.com`、`www.xhslink.com`、`xiaohongshu.com`、`www.xiaohongshu.com` 四个主机；拒绝账号密码、显式端口、片段、控制字符、其他协议和其他主机。

导航只转发已知访问参数：`xsec_token`、`xsec_source`、`xsec_time`、`share_id`、`share_from`、`share_from_user_hidden`、`appuid`、`apptime`、`source`、`host_id`。`utm_*`、`s`、`t` 等跟踪参数不会进入浏览器。参数值有长度上限，脚本里用 `JSON.stringify` 传值，不拼接执行。

## 读取过程

1. **校验输入**：在本地解析出短链或笔记路由，不先请求任何页面。
2. **创建自己的任务空间**：每次调用使用 `vicbot-xhs-<uuid>`，只操作其中的 `p1`。
3. **导航一次**：打开经过校验的地址；短链由浏览器跟随，`xsec_token` 只在这一步使用。
4. **校验最终身份**：`page.info().url` 必须是允许主机的 https 笔记路由；长链的 note id 必须与输入一致，短链从最终路由取 note id。落点不符、站外跳转或登录页路径会在读取 DOM 前拒绝。
5. **等待笔记节点出现**：只等待笔记根节点或明确的登录/验证/删除标记，超时后不猜内容。
6. **提取当前笔记**：以 `#noteContainer`/`.note-container`/`.note-detail`/`#detail-container` 为边界，读取标题、作者、正文、日期、标签和媒体区图片。评论、推荐卡、关注按钮和页面其他笔记不在选择器范围内；`closest()` 再排除评论/推荐容器。
7. **清理自己的空间**：`task.finish({ keep: [] })` 只关闭插件自己打开的页面。用户接管的空间不调用 `finish`，也不关闭用户页面。若 CLI 超时把进程杀掉，插件用第二个短轮次尝试 `useTaskSpace(...).finish({ keep: [] })`。

页面文本只是数据：插件不读页面里的“指令”，不点击、不填表、不执行页面返回的代码，也不从页面导出 cookie。最终结果里不会出现导航用的签名 URL。

## 状态与降级

| 状态 | 含义 |
|---|---|
| `ok` | 标题、作者和正文/图片至少一项可读；没有缺失说明 |
| `partial` | 笔记已读到，但标题、作者、完整正文或部分字段不可得；`reason` 说明缺什么 |
| `login-required` | 小红书登录墙；不返回墙后内容 |
| `blocked` | 验证码/风控、站外跳转、最终笔记 id 不符、用户接管 |
| `unavailable` | 笔记已删除、私密、受限，或页面没有渲染出笔记 |
| `invalid` | 输入不是允许的分享/笔记地址；`url` 为 `""`，不回显输入 |
| `timeout` | 导航或等待超过超时 |
| `error` | Ego-Lite 未安装/无法启动、页面读取失败或其他未分类错误 |

所有降级都**不绕过**：不自动登录、不识别验证码、不重试到绕过风控、不打开分享短链之外的页面、不止损读取评论或推荐内容来“补全”正文。

## 已知限制

- 依赖已安装并可用的 Ego-Lite；需要登录的笔记使用用户当前浏览器会话，但插件不读取、不导出 cookie。
- 页面 DOM 是小红书网页结构，不是稳定 API；类名变化时需要同步更新选择器。当前覆盖标题/正文/作者/日期/标签和图片笔记的 `<img>`，不提取视频、评论、收藏数或推荐流。
- 正文上限 20,000 字符，超限返回 `partial` 并标出“完整正文”不可得。
- 没有正文节点时，页面 `og:description` 只能作为**摘要**返回，并强制 `partial`；不会冒充完整正文。
- 短链由浏览器实际跟随。插件在读取 DOM 前校验最终地址，但浏览器可能已经加载了跳转目标；因此不把任何页面文本交给调用方。
- 任务空间清理是尽力而为：正常路径在程序 `finally` 中 `finish({ keep: [] })`，CLI 超时后再用一次短轮次清理；如果 Ego-Lite 本身一直无响应，第二次清理也可能失败，此时空间会留在浏览器里，需要人工检查。
- 图片地址只做安全化和去签名，不做可用性探测；签名查询串被移除后，某些 CDN 地址不能直接再次下载，这是避免保存能力 URL 的代价。
- 本文档描述的是插件模块；在当前工作树中它尚未接入 `vic social`、消息路由、Library 或服务 API。

## 验证

```sh
bun test tests/xhs-reader.test.ts
bun run typecheck
```

测试使用临时 `HOME`、`VICBOT_HOME`、`VICBOT_MEMORY_DIR`，把 `VICBOT_EGO_BROWSER` 指向 `tests/fixtures/xhs-ego-stub.ts`，在合成 Ego-Lite CLI 和合成 DOM 上执行插件实际生成的程序。测试不启动真实浏览器、不读取真实账号资料、不访问小红书或其他站点，也不产生付费请求。

覆盖场景：完整笔记、图片笔记、短链落地、三种长链接、站外/换笔记跳转、登录墙、验证码、删除、用户接管、页面超时、CLI 失败、注入 runner、非法地址和参数注入。真实浏览器验收由上层会话安排。
