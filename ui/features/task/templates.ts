import { tr, type IconName } from "../../core/dom";

/** Editable starting points. A template never changes permissions or sends a request. */
export function taskTemplates() {
  return [
    {
      icon: "spark" as IconName,
      name: tr('深度讨论', 'Deep discussion'),
      about: tr('查清研究现状，多方案深度权衡', 'Survey prior work & weigh options'),
      goal: tr('请结合已有研究深入讨论以下问题，并给出有依据的建议。\n', 'Discuss the following question in depth and recommend a course of action based on prior research.\n'),
      criteria: tr(
        '先明确研究问题和判断标准。分别调查各方向和交叉研究，列出实际检索的来源、日期与范围。\n列出代表论文的题名、年份、链接和实际阅读范围。题录、摘要和全文分开，区分直接证据和相邻工作。\n先用一段话说明结论，再比较方案、反例、数据和环境要求，给出最小验证方案。\n没有获准检索或资料不足时明确说明缺口并请求补充。没有检索记录时不得声称已完成现状调查。',
        'Define the question and decision criteria. Investigate each field and their intersection. Report sources, dates and search scope.\nName representative papers, years, links and what was read. Distinguish catalog records, abstracts and full text, and direct evidence from adjacent work.\nLead with a short conclusion. Compare options, counterexamples, required data and environment, then suggest a minimal validation.\nAsk for missing access or material. Never claim to have surveyed the field without search records.',
      ),
      discussion: true,
    },
    {
      icon: "book" as IconName,
      name: tr("文献综述", "Literature review"),
      about: tr("整理共识、分歧与研究空白", "Map findings, disagreements and gaps"),
      goal: tr("围绕以下研究问题，对比已有文献的结论和证据：", "Compare the findings and evidence for this research question: "),
      criteria: tr(
        "每项主要结论标注来源\n区分已读全文与仅有题录的文献\n列出仍未解决的问题",
        "Cite each major finding\nDistinguish full texts from catalog records\nList open questions",
      ),
    },
    {
      icon: "scale" as IconName,
      name: tr("方案比较", "Compare options"),
      about: tr("明确取舍，给出建议和依据", "Weigh trade-offs and recommend a choice"),
      goal: tr("结合我的使用场景，比较以下方案：", "Compare these options for my use case: "),
      criteria: tr(
        "按相同维度列出对比表\n说明各方案的局限和适用条件\n给出建议及可能改变建议的因素",
        "Compare options using the same criteria\nExplain limitations and conditions for each\nRecommend a choice and explain what could change it",
      ),
    },
    {
      icon: "edit" as IconName,
      name: tr("论文返修", "Manuscript revision"),
      about: tr("逐条回应审稿意见与修改点", "Match comments & track changes"),
      goal: tr(
        "根据原稿和审稿意见准备修订稿与逐条回复。材料位置：",
        "Prepare a revision and a point-by-point response. Source material: ",
      ),
      criteria: tr(
        "保留原稿不变\n每条意见对应回复和修改位置\n标明需要作者确认的内容",
        "Preserve the original manuscript\nMatch each comment to a response and change location\nFlag issues requiring author confirmation",
      ),
    },
  ];
}
export type TaskTemplate = Omit<ReturnType<typeof taskTemplates>[number], "icon"> & { icon?: IconName; project?: string };
