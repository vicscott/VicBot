# VicBot 能力插件协议 v1

适用范围见[能力插件与领域包](market.md)。外部能力协议服务于可选扩展。论文阅读、多文献比较等八项通用科研能力随核心交付。下方阅读速览示例演示如何对已授权摘录生成附加笔记，基础阅读无需安装该插件。

科研或生活工作流使用 `vicbot.capability/1`。宿主负责会话、模型选择、来源授权、任务验收和记忆入库。协议使用 JSON 数据，适用于不同语言编写的插件。插件版本采用 `major.minor.patch`，与协议版本独立。升级需要宿主兼容相同协议版本，新增权限需要重新授权。

```json
{
  "protocol": "vicbot.capability/1",
  "id": "my-lab.reading-notes",
  "version": "1.0.0",
  "name": "阅读速览",
  "description": "根据授权的文献摘录整理发现和待确认事项。",
  "permissions": ["source.read", "model.generate", "memory.propose"]
}
```

| 字段或权限 | 宿主行为 |
|---|---|
| `request` | 发送 `protocol`、`invocationId`、清单中的 `plugin.id` 和 `plugin.version`、`input`、实际 `grants`，以及本次授权的 `sources` |
| `input` | 包含 `text`，可附语言 `language` |
| `source.read` | 允许接收当前调用授权的 `{id,title,text}` 来源摘录，最多 16 条 |
| `model.generate` | 插件可提交模型请求，由宿主按用户配置选择后端并执行预算检查 |
| `library.propose` | 接受带 `title` 与 `sourceId` 的收藏建议，具体入库由宿主决定 |
| `memory.propose` | 接受带 `subject`、`text`、`area` 与 `sourceId` 的记忆建议。长期记忆经收件箱确认后进入召回 |

模型请求包含 `protocol`、`invocationId`、`callId`、`operation: "model.generate"`、`prompt` 和 `sourceIds`。宿主用相同的调用标识返回模型文本或错误。插件的最终输出须回传本次 `invocationId`，其中 `result.text` 是面向用户的内容，`sourceIds` 引用本次授权的来源。

```json
{
  "protocol": "vicbot.capability/1",
  "invocationId": "reading-01",
  "result": { "text": "文章的主要发现及局限", "sourceIds": ["source-1"] },
  "memory": [{
    "subject": "文献要点",
    "text": "带上下文的发现，注明适用条件。",
    "area": "research",
    "sourceId": "source-1"
  }]
}
```

`area` 可取 `research`、`life` 或 `general`。校验器拒绝未知字段、越权请求、未授权的来源 ID、错误调用标识和超长输入。供应商密钥、工作目录、完整会话和个人记忆由宿主管理。宿主默认只给当前调用必要的数据，插件产出的引用由宿主解析。

## 开发与投稿

1. 用发布者命名空间命名插件，例如 `my-lab.reading-notes`。准备 `manifest.json` 和一份 `{request, output, modelRequest?}` 测试样例，样例使用公开资料。
2. 运行 `bun run plugin:check manifest.json fixture.json`，校验权限、输入、模型请求和输出。领域包可运行 `bun run plugin:check pack.json`，沿用 `vicbot.pack/1`。
3. 未来开放投稿时，提交清单、测试样例、源码、许可证和申请权限的理由。审核发布需校验发布者身份、版本、包摘要和权限变化。上架和运行前还需具备隔离执行环境与面向用户的授权和撤销入口。

当前已经提供 v1 清单、调用、输出和测试样例的校验。现有市场继续安装声明式领域包，内置文章阅读能力继续由宿主注册。第三方能力的执行适配器、自动投稿、人工审核和发布渠道待接入。
