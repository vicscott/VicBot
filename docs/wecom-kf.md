# 企业微信·微信客服接入指南（WeCom Customer Service Bridge）

微信扫码后会打开「VicBot」的微信客服会话。之后可以从微信客服的历史会话进入。微信的普通好友通讯录由个人账号的加好友流程管理。

绑定后，你可以：

- 直接发送文字提问或下发任务（共享 VicBot 宿主机记忆、知识库与日常/工作数据）；
- 在客服对话里粘贴公众号文章、小红书笔记等链接；微信转发列表能否选择客服会话需要在手机上单独验证；
- 异步接收任务完成后的结果报告，以及在微信里直接回复「确认 / 取消」或文字内容来响应 VicBot 的审批/提问卡片。

> **安全边界**：与公众号桥一样，微信客服回调默认运行在独立的回环监听端口（`127.0.0.1:7422`），**绝不挂载在主 `/v1` 接口上**；所有入站消息仅授予 `standard` 权限，并且强制校验 `Host` 头、时间戳（≤ 300 秒）、SHA-1 `msg_signature` 和 AES-256-CBC `CorpID`。

---

如果本机代理无法连接，而企业微信接口可直连，可在 `~/.vicbot/daemon.env` 中设置 `VICBOT_NO_PROXY=qyapi.weixin.qq.com`，再用 `vicbot stop` 和 `vicbot start` 重启。已有的 `NO_PROXY` 列表会保留。此设置只改变网络路径，腾讯返回的 `95011` 仍需核对客服接入模式。

## 1. 获取凭据：先确认你走的是哪套形态

微信客服有两套形态，**凭据与回调位置都不能混用**，混用换来的就是 `95011` / `95012`：

| 形态 | 后台入口 | `VICBOT_WECOM_CORP_SECRET` 用哪个 | 回调 URL / Token / AESKey 填在哪 |
| --- | --- | --- | --- |
| **联合版**：由企业微信接管微信客服账号与消息（主流） | 企业微信管理后台 → 应用管理 → 微信客服 | **自建应用的 Secret** | **该自建应用**的「接收消息服务器」 |
| **独立版**：在微信客服后台独立使用，不由企业微信接管 | [微信客服后台](https://kf.weixin.qq.com/) | 「开发配置」里的微信客服 Secret | 微信客服后台的「开发配置」 |

后台里**看不到某个菜单，通常是形态不对**：企业微信管理后台没有「开发配置」，微信客服后台也没有「接收消息服务器」。形态说明见[官方文档：微信客服概览](https://developer.work.weixin.qq.com/document/path/94638)。

### 联合版（企业微信接管）

1. 登录企业微信管理后台 → **应用管理 → 微信客服** → 点开标题旁的 **「API」** 按钮 → 在「可调用接口的应用」中选择一个**自建应用**。为微信客服单独建一个应用：回调地址是应用级的，两个通道复用同一个应用会互相抢占。
2. 在同一页面 → **「通过API管理微信客服账号 - 企业内部开发」** → 把要用的客服账号（`wk...`）登记给这个自建应用 → 保存。设置成功后，该账号的消息与事件都回调给企业，企业微信官方的原生接待规则暂不生效，必须由 VicBot 及时收发消息。
3. 取凭据：
   - `VICBOT_WECOM_CORP_ID` = 企业 ID（`ww...`，我的企业 → 企业信息）
   - `VICBOT_WECOM_CORP_SECRET` = **该自建应用的 Secret**（不是微信客服后台「开发配置」里的 Secret；自 2023-12-01 起调 `/cgi-bin/kf/sync_msg`、`send_msg` 必须用自建应用 Secret）
   - `VICBOT_WECOM_TOKEN` = 自定义 Token（英文或数字，≤ 32 位）
   - `VICBOT_WECOM_AES_KEY` = 43 位 EncodingAESKey
4. 回调：**在同一个自建应用**里配置「接收消息服务器」→ URL 填 `https://<公网域名>/wecom-kf`，Token / EncodingAESKey 与第 3 步一致 → 保存，企业微信会立即验证该 URL。推送的事件是 `kf_msg_or_event`，携带 `OpenKfId` 与一次性 `Token`，VicBot 收到后再调 `sync_msg` 拉取正文，见[接收消息和事件](https://developer.work.weixin.qq.com/document/path/94670)。
5. 客服账号的接待人员要在该自建应用的**可见范围**内，否则接口返回 `60030`。
6. 把客服账号 `open_kfid` 写入 `VICBOT_WECOM_PAIR_ACCOUNT`，再用 `vicbot wecom-kf pair` 生成一次性绑定链接。

### 独立版（微信客服后台独立使用）

1. 登录 [微信客服后台](https://kf.weixin.qq.com/) → 创建客服账号（例如命名为 `VicBot`），记录 `open_kfid`。
2. 在 **开发配置** 中取 CorpID、微信客服 Secret、Token、EncodingAESKey，分别对应上面四个 `VICBOT_WECOM_*` 变量。
3. 在同一「开发配置」里填写回调 URL（同样指向 `/wecom-kf`）并开启 API。
4. 把 `open_kfid` 写入 `VICBOT_WECOM_PAIR_ACCOUNT`。

> 只有真正走到「开启 API / 登记给自建应用」这一步，消息才会离开企业微信自己的接待后台。前面几步做完但漏了这一步，表现是**后台看起来配好了、VicBot 却一条消息都收不到**。

---

## 2. 配置公网 HTTPS 回调转发

将公网 HTTPS 的 `/wecom-kf` 路径转发到本机 `127.0.0.1:7422`（不要转发 `/v1`）。

### 示例 A：Caddy

```caddy
bot.example.com {
    reverse_proxy /wecom-kf 127.0.0.1:7422
}
```

### 示例 B：Cloudflare Tunnel（`~/.cloudflared/config.yml`）

```yaml
ingress:
  - hostname: bot.example.com
    path: /wecom-kf
    service: http://127.0.0.1:7422
  - service: http_status:404
```

---

## 3. 配置环境变量并启动 VicBot

把配置放在 `$VICBOT_HOME/wecom-kf.env`，限制为当前用户可读（`chmod 600`）。同名环境变量优先。

```bash
export VICBOT_WECOM_CORP_ID="wwxxxxxxxxxxxxxxxx"
export VICBOT_WECOM_CORP_SECRET="your_kf_secret"
export VICBOT_WECOM_TOKEN="your_callback_token"
export VICBOT_WECOM_AES_KEY="your_43_char_encoding_aes_key"
export VICBOT_WECOM_PUBLIC_HOST="bot.example.com"
export VICBOT_WECOM_PAIR_ACCOUNT="wkxxxxxxxx"
export VICBOT_WECOM_OPEN_KFIDS="wkxxxxxxxx"
```

启动 VicBot 后填写回调地址 `https://bot.example.com/wecom-kf`：联合版填在**自建应用的「接收消息服务器」**，独立版填在微信客服后台的「开发配置」。保存时企业微信会立即验证 Token 和 EncodingAESKey，验证不通过不会生效。如果仅需微信回调，在 `wecom-kf.env` 中设置 `VICBOT_WECOM_RELAY_SSH=用户@主机` 和 `VICBOT_WECOM_RELAY_PORT=17422`，保留 `VICBOT_RELAY_SSH` 为空。该隧道只转发微信客服监听端口。已经启用设备 Relay 的主机可沿用其 SSH 目标，两个通道须使用不同的远端端口。腾讯云 Caddy 将 `/wecom-kf` 转到此独立隧道。

```sh
vicbot wecom-kf pair
vicbot wecom-kf status
vicbot wecom-kf unbind
```

在 VicBot 的「插件市场 → 打开微信连接 → 绑定微信客服」点「生成绑定二维码」。如果没有微信连接入口，先在插件市场安装微信插件，并确认服务端已配置微信客服。用自己的微信扫码并进入客服会话。二维码五分钟内可绑定一次。生成新码会作废上一张未使用的码。每个客服账号保留一个扫码绑定，重新扫码会替换原绑定。绑定完成后，发送一条消息即可开始聊天。

如果暂时无法保存回调配置，可以为单人绑定启用 `VICBOT_WECOM_POLL_OWNER=1`。VicBot 通过微信客服官方接口读取绑定事件和已绑定微信的新消息。定时读取通常需要等约 30 秒，收到正常回调时优先使用回调。腾讯返回 `45009` 时，备用轮询至少暂停 90 秒，连续失败时最长等待 5 分钟。

---

## 已绑定但收不到消息

扫码绑定只记录用户与客服的对应关系。检查 `daemon-console.log` 中最近的 `WeCom KF polling` 或 `WeCom KF sync` 错误。

先用最小请求分辨"进不来"还是"没绑定"：`gettoken` 成功而 `sync_msg` 报错，说明凭据可用但账号还没交给 API；`gettoken` 本身就失败，才是网络或 IP 白名单问题（企业可信 IP 变更后同样会失败）。`/id` 在准入检查之前处理，所以**只要消息进得来，未绑定的用户也一定会收到一条 `external_userid`**；连 `/id` 都没有回音，就不是绑定或白名单的问题，而是入站根本没到进程。

如果服务是从更早的会话一直跑着的，换网、开关 VPN 或系统休眠之后进程内的连接会失效：日志里会持续出现 `Unable to connect. Is the computer able to access the url?`，而此时新开一个进程访问同一个地址却是通的。遇到这种情况先重启服务，再判断是不是真的出网问题。

根据[企业微信错误码](https://developer.work.weixin.qq.com/document/path/90455)，`95011`「已在企业微信使用微信客服」= 联合版环境却用了独立版「开发配置」的 Secret，改用自建应用 Secret；`95012`「未在企业微信使用微信客服」= 反过来，独立版环境用了联合版的 Secret；`95017`「API 功能没有被开启」= 「API」按钮里还没把客服账号登记给自建应用。核对同一管理后台的企业 ID、客服账号和回调配置，在本机更新 `wecom-kf.env` 后重启服务。不要把 Secret 发到聊天中。

如果本地代理已停止且允许企业微信直连，在启动服务时将 `qyapi.weixin.qq.com` 追加到 `NO_PROXY`。该环境变量仅在当前进程及其子进程中生效。重新启动后先发送 `/help` 核实收发，再验证转发文章。

## 4. 全部环境变量说明

| 变量名 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `VICBOT_WECOM_CORP_ID` | 是 | — | 企业微信 CorpID（`ww...`） |
| `VICBOT_WECOM_CORP_SECRET` | 是 | — | 微信客服应用 Secret |
| `VICBOT_WECOM_TOKEN` | 是 | — | 回调校验 Token |
| `VICBOT_WECOM_AES_KEY` | 是 | — | 43 位 EncodingAESKey |
| `VICBOT_WECOM_PUBLIC_HOST` | 是 | — | 腾讯回调请求的公网域名（与 `Host` 头严格匹配） |
| `VICBOT_WECOM_USERS` | 否 | 空（发现模式） | 逗号分隔的允许 `external_userid` 白名单 |
| `VICBOT_WECOM_OPEN` | 否 | `0` | 设为 `1` 允许所有客户以 `standard` 权限对话 |
| `VICBOT_WECOM_OPEN_KFIDS` | 否 | 空（全部） | 逗号分隔的 `open_kfid` 过滤列表 |
| `VICBOT_WECOM_PAIR_ACCOUNT` | 扫码绑定必填 | 空 | 接受扫码绑定的客服账号 `open_kfid` |
| `VICBOT_WECOM_RELAY_SSH` | 否 | 空 | 仅转发微信客服回调的 SSH 目标，格式为 `user@host` |
| `VICBOT_WECOM_RELAY_PORT` | 腾讯云 Relay 接入必填 | 空 | 独立的云端回环端口，默认 Caddy 部署使用 `17422` |
| `VICBOT_WECOM_POLL_OWNER` | 否 | `0` | 启用单人绑定的消息轮询备用通道 |
| `VICBOT_WECOM_WELCOME` | 否 | 空 | 用户进入会话时自动发送的欢迎语（`enter_session` 事件） |
| `VICBOT_WECOM_CHAT` | 否 | `1` | `1` = 普通消息按日常对话/任务处理；`0` = 默认按资料/论文收录处理 |
| `VICBOT_WECOM_READ_ARTICLES` | 否 | `0` | 设为 `1` 允许自动抓取转发的 `mp.weixin.qq.com` 文章正文，并允许普通小红书分享自动读取正文 |
| `VICBOT_XHS_READ_SHARES` | 否 | `0` | 设为 `1` 允许普通小红书分享自动读取正文（显式 `/read` 不受此开关限制） |
| `VICBOT_WECOM_CALLBACK_HOST` | 否 | `127.0.0.1` | 回调监听地址（默认仅允许回环/私网） |
| `VICBOT_WECOM_CALLBACK_PORT` | 否 | `7422` | 回调监听端口 |
| `VICBOT_WECOM_PATH` | 否 | `/wecom-kf` | 回调路径 |
| `VICBOT_WECOM_ALLOW_PUBLIC_BIND` | 否 | `0` | 设为 `1` 才允许绑定非私网地址 |

> 使用 `vic service install` 安装系统服务时，上述 `VICBOT_WECOM_*`、`VICBOT_XHS_READ_SHARES`（以及自动更新的 `VICBOT_UPDATE_*`）环境变量会自动透传到服务配置中。

---

## 5. 常用指令与转发方式

- **普通聊天与任务**　可以连续发消息。微信和客户端共用最多 5 个执行名额，满额后新消息先排队。不同问题独立回答，明确的追问在答复后归入原会话。`/new` 强制开启独立会话。
- **转发小红书 / 公众号文章**：
  - 在小红书复制口令或链接，粘贴到客服对话。VicBot 会清洗「复制本条信息，打开小红书」等口令模板，先按分享收藏标题、多行摘要和规范链接；签名参数只私下交给 reader，不出现在收藏、回复或导出里。
  - 转发小红书 `link` 卡片时，标题、多行摘要和长链接都作为卡片数据保存；摘要里有问号也不会被当成用户提问或待确认卡片的回答。分享标题、规范链接和客服回复会写入共享聊天历史，不关联当前待确认任务。插件市场里明确设置的小红书自动读取开关优先于 `VICBOT_WECOM_READ_ARTICLES` 和 `VICBOT_XHS_READ_SHARES` 提供的默认值；统一内容策略（设置 → 通用 → 内容读取）中的插件覆盖优先于默认值和通道设置，详见 [content-policy.md](content-policy.md)。自动读取开启时，客服先收到「正在读取」回执。读取成功后，VicBot 根据正文初判内容类型并按类型选取原文摘录。`/read <小红书链接>` 单次读取；`/paper save <链接>` 或 `vic social xhs save` 仍然只收藏。登录墙、超时或读取失败会保留收藏并明确说明没有读到正文。
  - 聊天模式下，粘贴单条公众号链接或转发文章卡片即可收藏。默认只保存链接。设置 `VICBOT_WECOM_READ_ARTICLES=1` 后，VicBot 会在客户端创建阅读会话，微信先收到回执，正文读取后收到速览和两个选项。能核对论文身份时会补发作者原文摘要与来源链接，过长的摘要可在客户端查看。回复 `1` 将速览保存为来源记忆，回复 `2` 才启动深入解读。多篇待选时回复 `#任务号 2`。取不到论文正文时，回复 `1` 继续搜索、`2` 自己上传、`3` 停止并保留速览。上传请在客户端原会话附上 PDF 并发送「补充原文」。任务超过 20 秒会补发一次进度。重复分享复用同一条收藏。可用 `/read <文章链接>` 单次阅读，或 `/paper save <文章链接>` 只收藏。带问题的文本仍按对话处理。
  - M20 前真机验收时，扫码绑定后从公众号文章菜单选择「发送给朋友」，记录微信版本、是否列出客服、是否收到卡片回执、知识库中的标题和原文地址。再复制同一链接单独发给客服，检查只有一条记录。两条路径分别记录结果。若列表没有客服，将直接转发记为未通过。
- **常用命令**：
  - `/new <内容>`：开启新对话/新任务
  - `/status`：查看当前任务进度
  - `/paper [save] <链接>`：保存论文/资料到知识库（加 `save` 仅保存不做简报）
  - `/id`：查看自己的 `external_userid` 与 `open_kfid`
  - `/help`：显示帮助
- **响应卡片**：当任务弹出审批/提问卡片时，VicBot 会推送提示消息到微信；直接回复「确认 / 取消」或具体答复内容即可继续执行。

> 注意：微信客服协议规定，用户发消息后 48 小时内客服最多可主动回复 5 条消息，单条文本上限 2048 UTF-8 字节；VicBot 会自动按 UTF-8 字符边界分段并在超长时提示前往 Web/桌面端查看完整内容。
