import type { Evidence } from "./evidence";

/**
 * What a record can support, and whose voice it is in.
 *
 * The tower already keeps authorship (`person`, `host`, `model`, `synthesis`, `external`) apart from
 * record state ("current", "superseded"). A chat answer needs one more distinction that the answer
 * path never had to make: whether a sentence is the material's own words or our summary of it, and
 * whether it is the person's view or an inference we generated. Those are different claims about the
 * world, so they are named instead of being left to the writer's prose.
 *
 * The two axes are independent on purpose. `tier` answers "how far is this from the original?", and
 * `voice` answers "who is speaking?". A generated hypothesis is not a weak source; it is not a source
 * at all, and a person's view is authoritative about what they think without being evidence that the
 * world is that way.
 */

/** How far a record is from the material it describes. */
export type SourceTier = "primary" | "secondary" | "hypothesis";

/** Who is speaking in this record. */
export type SourceVoice = "person" | "host" | "generated" | "external";

export interface SourceStanding {
  tier: SourceTier;
  voice: SourceVoice;
}

/**
 * The standing of one evidence record, or null when the record does not say.
 *
 * A legacy note is the only case that returns null. It was written before authorship was recorded,
 * so treating it as anyone's words would be a guess; the caller says the origin is unknown instead.
 */
export function evidenceStanding(evidence: Evidence | undefined | null): SourceStanding | null {
  if (!evidence) return null;
  if (evidence.layer === "source") return { tier: "primary", voice: "external" };
  if (evidence.layer === "knowledge") {
    if (evidence.origin === "synthesis") return { tier: "hypothesis", voice: "generated" };
    if (evidence.origin === "inferred-term") return { tier: "hypothesis", voice: "generated" };
    // A confirmed term is vocabulary the person accepted; it orients a reading but is not the
    // original material, and it is not evidence about a finding.
    return { tier: "secondary", voice: "host" };
  }
  if (evidence.record === "message") {
    return evidence.origin === "person"
      ? { tier: "primary", voice: "person" }
      : { tier: "secondary", voice: "host" };
  }
  switch (evidence.origin) {
    case "person":
      return { tier: "primary", voice: "person" };
    case "model":
      return { tier: "hypothesis", voice: "generated" };
    case "plugin":
    case "external":
      return { tier: "secondary", voice: "external" };
    default:
      // `legacy`: the record predates authorship. Nothing may be claimed about whose words it is.
      return null;
  }
}

/** True when at least one supplied record is the material's own words. */
export function hasPrimary(standings: readonly (SourceStanding | null)[]): boolean {
  return standings.some((standing) => standing?.tier === "primary");
}

/** True when the person said it; their view is authoritative about what they think, and nothing more. */
export function isPersonView(standing: SourceStanding | null): boolean {
  return standing?.voice === "person";
}

/** The label table: one tier and one voice, in the person's language. */
const LABELS: Record<SourceTier, Record<SourceVoice, [string, string]>> = {
  primary: {
    person: ["你的原话", "Your words"],
    host: ["VicBot 当时的回复", "Earlier VicBot response"],
    generated: ["生成的假设", "Generated hypothesis"],
    external: ["原文", "Original material"],
  },
  secondary: {
    person: ["你之前的转述", "Your earlier paraphrase"],
    host: ["我们的整理", "Our summary"],
    generated: ["模型整理的笔记", "Model-generated note"],
    external: ["外部整理", "External material"],
  },
  hypothesis: {
    person: ["待确认的想法", "An idea to check"],
    host: ["待确认的判断", "An unconfirmed view"],
    generated: ["生成的假设", "Generated hypothesis"],
    external: ["外部推测", "External speculation"],
  },
};

/**
 * The short label an answer may put in front of a record.
 *
 * The wording is the one the continuity answer already uses for the same distinction, so the person
 * reads one vocabulary in a direct recall and in Talk.
 */
export function standingLabel(standing: SourceStanding, language: "zh" | "en"): string {
  const [zh, en] = LABELS[standing.tier][standing.voice];
  return language === "zh" ? zh : en;
}
