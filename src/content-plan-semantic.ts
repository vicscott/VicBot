import { capabilityRequestId } from "./capabilities/registry";
import { contentPlanFor, contentPrimaryOf, contentTagsOf, CONTENT_PRIMARY_VALUES, type ContentPlan, type ContentPrimary } from "./content-plan";
import { isReadingImageEvidence, READING_IMAGE_LIMIT } from "./reading-images";
import { semanticService } from "./semantics";
import type { Task } from "./types";
import type { ArticleRecord } from "./types";

/** A previously validated classification is reused instead of asking the model again. */
function storedPlan(task: Task): ContentPlan | null {
  const primary = contentPrimaryOf(task.meta.contentPrimary);
  if (!primary) return null;
  let raw: unknown = task.meta.contentTags ?? "[]";
  try {
    raw = JSON.parse(task.meta.contentTags ?? "[]");
  } catch {}
  const tags = contentTagsOf(raw, primary);
  const practical = primary === "resources" || primary === "tutorial" || primary === "notice"
    || primary === "lifestyle" || primary === "travel" || primary === "opinion";
  const academic = primary === "paper" || primary === "review" || tags.includes("paper") || tags.includes("review");
  return contentPlanFor(primary, tags, task.meta.readingSearch === "1" || (!practical && academic));
}

/**
 * The semantic first pass for a new reading.
 *
 * The deterministic rules still supply the evidence-shaped prompt and a backward-compatible reading
 * for legacy records, but a new article's primary label and additional labels are decided by the
 * unified semantic service. A model failure is an explicit failure: a reading does not silently fall
 * back to a keyword guess.
 */
export async function planContentSemantic(record: ArticleRecord, task: Task, language: "zh" | "en"): Promise<ContentPlan> {
  const stored = storedPlan(task);
  if (stored) return stored;
  const title = record.metadata?.title ?? "";
  const venue = [record.metadata?.author, record.metadata?.accountName, record.paper?.venue].filter(Boolean).join(" · ");
  const evidence = record.evidence ?? [];
  // Every one of the first ten reading images is offered to classification; the old six-excerpt cut
  // could drop them before the model ever saw the picture text.
  const images = evidence.filter(isReadingImageEvidence).slice(0, READING_IMAGE_LIMIT);
  const textEvidence = evidence.filter((item) => !isReadingImageEvidence(item)).slice(0, 12);
  const text = [title, venue, ...images.map((item) => item.text), record.content?.excerpt ?? "", ...textEvidence.map((item) => item.text)]
    .filter(Boolean).join("\n").slice(0, 24_000);
  const result = await semanticService().classify({
    requestId: `${capabilityRequestId(task) ?? task.id}:content`,
    text,
    labels: [...CONTENT_PRIMARY_VALUES],
    maxItems: 6,
    timeoutMs: 30_000,
    authorization: {
      taskId: task.id,
      requestId: capabilityRequestId(task),
      kinds: ["answer"],
      scope: task.meta.actorScope === "full" || task.meta.actorScope === "standard" || task.meta.actorScope === "notify" ? task.meta.actorScope : "standard",
    },
  });
  if (!result.ok) {
    throw new Error(language === "zh"
      ? `内容分类服务不可用（${result.reason}），这次阅读没有开始。`
      : `The content-classification service is unavailable (${result.reason}); this reading did not start.`);
  }
  const primary = contentPrimaryOf(result.value.label) ?? "general";
  const labels = (result.value.labels.length ? result.value.labels : [result.value.label])
    .map((label) => contentPrimaryOf(label))
    .filter((label): label is ContentPrimary => !!label);
  const tags = contentTagsOf(labels, primary);
  const practical = primary === "resources" || primary === "tutorial" || primary === "notice"
    || primary === "lifestyle" || primary === "travel" || primary === "opinion";
  const academic = primary === "paper" || primary === "review" || tags.includes("paper") || tags.includes("review");
  // Only the semantic labels and explicit bibliographic protocol (DOI/arXiv/PMID) decide whether a
  // paper lookup is central. The old lexical plan is not consulted.
  const explicitPaper = !!(record.paper?.doi || record.paper?.arxiv || record.paper?.pmid);
  const searchPaper = !practical && (academic || explicitPaper);
  return contentPlanFor(primary, tags, searchPaper);
}
