# 企业微信·微信客服接入指南（WeCom Customer Service Bridge）

通过企业微信官方的 **微信客服（`kf.weixin.qq.com`）**，微信用户可以直接在微信里打开或置顶「VicBot」，像和好友聊天一样：

- 直接发送文字提问或下发任务（共享 VicBot 宿主机记忆、知识库与日常/工作数据）；
- 在微信公众号文章、**小红书**、知乎、B 站等 App 里点击 **分享 → 分享给微信好友**，选择「VicBot」直接转发链接/卡片；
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
4. 在后台生成客服链接 / 二维码，用微信扫码即可在微信内打开「VicBot」聊天窗口（可置顶或添加到微信浮窗/常用聊天）。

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

先以**发现模式（白名单为空）**启动 VicBot，用来获取你自己的 `external_userid`：

```bash
export VICBOT_WECOM_CORP_ID="wwxxxxxxxxxxxxxxxx"
export VICBOT_WECOM_CORP_SECRET="your_kf_secret"
export VICBOT_WECOM_TOKEN="your_callback_token"
export VICBOT_WECOM_AES_KEY="your_43_char_encoding_aes_key"
export VICBOT_WECOM_PUBLIC_HOST="bot.example.com"
```

启动 VicBot 后，到微信客服后台填写回调 URL：`https://bot.example.com/wecom-kf`，点击保存验证（GET 校验自动完成）。

接着在微信里打开 VicBot 客服窗口，发送任意消息或 `/id`：
- 发现模式下，VicBot 会直接回复你的 `external_userid`（例如 `wmxxxxxxxx`）且不会执行任何任务；
- 将其填入白名单后重启 VicBot 即可开始使用：

```bash
export VICBOT_WECOM_USERS="wmxxxxxxxx"
```

如果是面向外部客户的公开客服部署（不预填白名单），可显式开启：

```bash
export VICBOT_WECOM_OPEN=1
```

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
  - 小红书内点 **分享 → 微信好友**（或复制口令/链接粘贴发送），VicBot 会自动清洗「复制本条信息，打开小红书」等口令模板并保留标题、`xhslink.com` 链接或小程序卡片信息；
  - 公众号文章直接转发卡片，或发送 `/paper save <链接>` 仅存入知识库、`/paper <链接>` 存库并生成简报、`/read <文章链接>` 提取文中论文。
- **常用命令**：
  - `/new <内容>`：开启新对话/新任务
  - `/status`：查看当前任务进度
  - `/paper [save] <链接>`：保存论文/资料到知识库（加 `save` 仅保存不做简报）
  - `/id`：查看自己的 `external_userid` 与 `open_kfid`
  - `/help`：显示帮助
- **响应卡片**：当任务弹出审批/提问卡片时，VicBot 会推送提示消息到微信；直接回复「确认 / 取消」或具体答复内容即可继续执行。

> 注意：微信客服协议规定，用户发消息后 48 小时内客服最多可主动回复 5 条消息，单条文本上限 2048 UTF-8 字节；VicBot 会自动按 UTF-8 字符边界分段并在超长时提示前往 Web/桌面端查看完整内容。
