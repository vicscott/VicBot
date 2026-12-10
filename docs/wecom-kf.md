# 企业微信·微信客服接入指南（WeCom Customer Service Bridge）

微信扫码后会打开「VicBot」的微信客服会话。之后可以从微信客服的历史会话进入。微信的普通好友通讯录由个人账号的加好友流程管理。

绑定后，你可以：

- 直接发送文字提问或下发任务（共享 VicBot 宿主机记忆、知识库与日常/工作数据）；
- 在客服对话里粘贴公众号文章、小红书笔记等链接；微信转发列表能否选择客服会话需要在手机上单独验证；
- 异步接收任务完成后的结果报告，以及在微信里直接回复「确认 / 取消」或文字内容来响应 VicBot 的审批/提问卡片。

> **安全边界**：与公众号桥一样，微信客服回调默认运行在独立的回环监听端口（`127.0.0.1:7422`），**绝不挂载在主 `/v1` 接口上**；所有入站消息仅授予 `standard` 权限，并且强制校验 `Host` 头、时间戳（≤ 300 秒）、SHA-1 `msg_signature` 和 AES-256-CBC `CorpID`。

---

## 1. 在微信客服后台获取凭据

1. 登录 [微信客服后台](https://kf.weixin.qq.com/)（或企业微信管理后台 → 应用管理 → 微信客服），创建一个客服账号（例如命名为 `VicBot`），记录其 `open_kfid`（可选，格式 `wk...`）。
2. 在 **开发配置**（通过 API 管理微信客服）中获取以下 4 项凭据：
   - **企业 ID（CorpID）**：`ww...` → `VICBOT_WECOM_CORP_ID`
   - **Secret（微信客服 Secret）** → `VICBOT_WECOM_CORP_SECRET`
   - **Token** → `VICBOT_WECOM_TOKEN`
   - **EncodingAESKey**（43 位）→ `VICBOT_WECOM_AES_KEY`
3. 在「接待人员」设置中将该客服账号切换为 **通过 API 接待**。
4. 将此客服账号的 `open_kfid` 写入 `VICBOT_WECOM_PAIR_ACCOUNT`。VicBot 会向微信申请带一次性参数的专用绑定链接。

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

启动 VicBot 后，在微信客服后台填写回调地址 `https://bot.example.com/wecom-kf`，保存时企业微信会验证 Token 和 EncodingAESKey。如果使用腾讯云 Relay，在主机设置 `VICBOT_RELAY_SSH`，在客服配置设置 `VICBOT_WECOM_RELAY_PORT=17422`。腾讯云 Caddy 将 `/wecom-kf` 转到此独立隧道。

```sh
vicbot wecom-kf pair
vicbot wecom-kf status
vicbot wecom-kf unbind
```

也可以在 VicBot 的「设置 → 设备管理 → 微信客服」点「生成微信绑定二维码」。用自己的微信扫码并进入客服会话。二维码五分钟内可绑定一次。生成新码会作废上一张未使用的码。每个客服账号保留一个扫码绑定，重新扫码会替换原绑定。绑定完成后，发送一条消息即可开始聊天。

如果暂时无法保存回调配置，可以为单人绑定启用 `VICBOT_WECOM_POLL_OWNER=1`。VicBot 通过微信客服官方接口读取绑定事件和已绑定微信的新消息。定时读取通常需要等约 30 秒，收到正常回调时优先使用回调。

---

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
| `VICBOT_WECOM_RELAY_PORT` | 腾讯云 Relay 接入必填 | 空 | 独立的云端回环端口，默认 Caddy 部署使用 `17422` |
| `VICBOT_WECOM_POLL_OWNER` | 否 | `0` | 启用单人绑定的消息轮询备用通道 |
| `VICBOT_WECOM_WELCOME` | 否 | 空 | 用户进入会话时自动发送的欢迎语（`enter_session` 事件） |
| `VICBOT_WECOM_CHAT` | 否 | `1` | `1` = 普通消息按日常对话/任务处理；`0` = 默认按资料/论文收录处理 |
| `VICBOT_WECOM_READ_ARTICLES` | 否 | `0` | 设为 `1` 允许自动抓取转发的 `mp.weixin.qq.com` 文章正文 |
| `VICBOT_WECOM_CALLBACK_HOST` | 否 | `127.0.0.1` | 回调监听地址（默认仅允许回环/私网） |
| `VICBOT_WECOM_CALLBACK_PORT` | 否 | `7422` | 回调监听端口 |
| `VICBOT_WECOM_PATH` | 否 | `/wecom-kf` | 回调路径 |
| `VICBOT_WECOM_ALLOW_PUBLIC_BIND` | 否 | `0` | 设为 `1` 才允许绑定非私网地址 |

> 使用 `vic service install` 安装系统服务时，上述 `VICBOT_WECOM_*`（以及自动更新的 `VICBOT_UPDATE_*`）环境变量会自动透传到服务配置中。

---

## 5. 常用指令与转发方式

- **普通聊天 / 安排任务**：直接发文字即可；连续消息会自动挂在当前会话下。
- **转发小红书 / 公众号文章**：
  - 在小红书复制口令或链接，粘贴到客服对话。VicBot 会清洗「复制本条信息，打开小红书」等口令模板并保留标题和 `xhslink.com` 链接。
  - 在公众号文章菜单里复制链接，再发送 `/paper save <链接>` 仅存入知识库、`/paper <链接>` 存库并生成简报，或发送 `/read <文章链接>` 提取文中论文。
- **常用命令**：
  - `/new <内容>`：开启新对话/新任务
  - `/status`：查看当前任务进度
  - `/paper [save] <链接>`：保存论文/资料到知识库（加 `save` 仅保存不做简报）
  - `/id`：查看自己的 `external_userid` 与 `open_kfid`
  - `/help`：显示帮助
- **响应卡片**：当任务弹出审批/提问卡片时，VicBot 会推送提示消息到微信；直接回复「确认 / 取消」或具体答复内容即可继续执行。

> 注意：微信客服协议规定，用户发消息后 48 小时内客服最多可主动回复 5 条消息，单条文本上限 2048 UTF-8 字节；VicBot 会自动按 UTF-8 字符边界分段并在超长时提示前往 Web/桌面端查看完整内容。
