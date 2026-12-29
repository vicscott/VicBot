import { tr } from "../../core/dom";

/** Editable starting points. A template never changes permissions or sends a request. */
export function taskTemplates() {
  return [
    {
      name: tr("文献综述", "Literature review"),
      about: tr("整理共识、分歧与研究空白", "Map findings, disagreements and gaps"),
      goal: tr("围绕以下研究问题，对比已有文献的结论和证据：", "Compare the findings and evidence for this research question: "),
      criteria: tr(
        "每项主要结论标注来源\n区分已读全文与仅有题录的文献\n列出仍未解决的问题",
        "Cite each major finding\nDistinguish full texts from catalog records\nList open questions",
      ),
    },
    {
      name: tr("方案比较", "Compare options"),
      about: tr("明确取舍，给出建议和依据", "Weigh trade-offs and recommend a choice"),
      goal: tr("结合我的使用场景，比较以下方案：", "Compare these options for my use case: "),
      criteria: tr(
        "按相同维度列出对比表\n说明各方案的局限和适用条件\n给出建议及可能改变建议的因素",
        "Compare options using the same criteria\nExplain limitations and conditions for each\nRecommend a choice and explain what could change it",
      ),
    },
    {
      name: tr("论文返修", "Manuscript revision"),
      about: tr("逐条回应意见，核对修改位置", "Track changes and responses to reviewers"),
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
export type TaskTemplate = ReturnType<typeof taskTemplates>[number] & { project?: string };
