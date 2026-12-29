# VicBot 专业插件

插件按安装目录独立启用。可用 `vic pro list` 检查当前状态，用 `vic pro disable conference` 等命令关闭。测试使用隔离目录，个人安装的设置不受影响。

```sh
vic pro enable latex
vic pro enable conference
vic pro enable documents
```

## LaTeX 与文档

```sh
vic pro latex inspect ./thesis
vic pro latex edit ./thesis main.tex --find '旧标题' --replace '新标题'
vic pro latex compile ./thesis --compiler xelatex --json
vic pro documents citations ./thesis/main.tex --bib ./thesis/references.bib
vic pro documents compare ./R1/paper.tex ./R2/paper.tex
```

编辑默认显示预览，显式附加 `--apply` 才会写入。编译需要本机 TeX 环境，默认输出到项目中的 `build/vicbot`。编译关闭 shell escape，使用 latexmk 时跳过配置脚本。仅编译可信项目。引用检查为静态分析，无法验证文献原文或替代完整的 Biber 编译。

## 会议安排

启用 `conference` 后，Talk 能把请求语义判断为会议/日程后，从单张清晰日程图片的识别文本中提取形如 `09:20-10:10 B Writing` 的场次和 `Walk time A to B: 10 minutes` 的步行信息，为同日转场计算离场时间。是否属于日程请求由统一语义服务判定；多张图片、复杂表格或缺少步行时间时，自动计算可能不可用。

需要可复查的安排或日历时，可把以下示例保存为 `agenda.json`，日期按实际会议填写。

```json
{
  "talks": [
    {"id":"open","title":"Open Science","day":"2026-05-01","start":"09:00","end":"10:00","room":"A"},
    {"id":"write","title":"Academic Writing","day":"2026-05-01","start":"09:20","end":"10:10","room":"B"},
    {"id":"review","title":"Peer Review","day":"2026-05-01","start":"10:25","end":"11:00","room":"A"}
  ],
  "preferences":{"mustSee":["write","review"],"allowPartial":true,"walking":{"defaultMinutes":10}}
}
```

```sh
vic pro conference schedule agenda.json --out plan.json
vic pro conference export plan.json --out calendar.ics
```

先安排必听场次，再依偏好选择其余场次。允许部分出席时，可在示例中听开场至 09:10。这个算法不保证全局最优。日历使用当地浮动时间，导入其他时区前请核对时间。导出不会覆盖已有文件。

## 调用范围

`vic pro` 直接处理用户指定的本地路径。启用后，共享工具目录里的 `conference plan`、`latex citations` 和 `documents diff` 仅处理传入的文本或 JSON。工作会话无权通过这些调用打开任意文件、执行编译或导出日历。与任务绑定的调用将检查摘要写入 `plugin.receipt`，交接报告仅采纳通过结构校验的回执。
