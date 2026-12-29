import type { SavedSource } from "./types";

/** Rank actual source sentences, without treating a forwarded post as a personal opinion. */
export function sourcePoints(source: Pick<SavedSource, "articleEvidence">, query = "", limit = 5) {
  const hints = query.toLowerCase().match(/[a-z]{3,}|[\u4e00-\u9fff]{2,}/g) ?? [];
  const candidates: { text: string; score: number }[] = [];
  let tool = "";
  for (const e of source.articleEvidence ?? []) {
    if (!/^https:\/\/mp\.weixin\.qq\.com\//i.test(e.sourceUrl) || e.section.startsWith("paper:")) continue;
    const raw = e.text
      .replace(/\s+/g, " ")
      .replace(/^[-•]\s*/, "")
      .trim();
    if (/工具\s*\([^)]+\)[:：]?$/.test(raw) && raw.length < 55) {
      tool = raw.replace(/[:：]$/, "");
      continue;
    }
    for (let s of raw.split(/(?<=[。！？])/u)) {
      s = s.trim().replace(/^[-•]\s*/, "");
      if (tool && /^用途[:：]/.test(s)) s = tool + "：" + s.slice(3).trim();
      tool = "";
      if (
        s.length < 12 ||
        s.length > 190 ||
        /关注|扫码|推广|转载|投稿咨询|绘图服务|停更|前段时间|点击阅读|原文链接|https?:|二维码|广告|往期|商务合作|优惠|限时|点赞|转发给/.test(
          s,
        )
      )
        continue;
      if (/这个调整|这个方法|这样操作|如图所示|下面我们/.test(s)) continue;
      s = s.replace(/”([^“”]+)“/g, "“$1”").replace(/\s+([，。])/g, "$1");
      const score =
        Number(
          /快捷键|ctrl[+＋]|shift[+＋]|alt[+＋]|命令|菜单|双击|右键|直接选择工具|导出|保存为|设置为|按住|拖动|缩放/i.test(s),
        ) *
          5 +
        Number(
          /调整|修改|选中|应用|打开|关闭|选择|建议|注意|截止|报名|地址|费用|准备|适合|步骤|需要|避免|申请|下载|要求|结论|发现/.test(
            s,
          ),
        ) *
          3 +
        Number(/\d+(?:%|年|月|元|日|点|pt)|[“”]/i.test(s)) * 2 +
        Number(s.length <= 95) +
        hints.filter((h) => s.toLowerCase().includes(h)).length * 2;
      candidates.push({ text: s, score });
    }
  }
  const seen = new Set<string>();
  return candidates
    .sort((a, b) => b.score - a.score)
    .filter((c) => {
      const k = c.text.slice(0, 12);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, limit)
    .map((c) => c.text);
}
