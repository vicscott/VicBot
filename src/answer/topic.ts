/**
 * Literal lexical matching for the Host answer path.
 *
 * A trusted caller supplies the words. The semantic decision turns a message into either a
 * structured personal query (concept clauses with the spellings the caller chose) or a literal
 * topic string. This module never expands a synonym, never parses a question and never classifies
 * an intent; it only answers "does this text contain this term" and how strongly the text covers
 * the clauses it was given.
 *
 * `TopicExpansion` and `expandTopic` remain as the literal tokenizer older callers already use.
 * Their `expanded`, `phrases` and `fragments` fields are always empty: no local table can add a
 * word the caller did not supply.
 */
import { matchTerms } from "../continuity/intent";

export interface TopicExpansion {
  /** The subject the caller named, before tokenization. */
  original: string;
  /** Literal query terms, in query order. */
  terms: string[];
  /** Always empty: equivalent spellings come from the caller's structured query. */
  expanded: string[];
  /** All literal terms used for matching, original first. */
  all: string[];
  /** Always empty: a caller-supplied clause carries its own complete forms. */
  phrases: string[];
  /** Always empty: there are no locally generated fragments to suppress. */
  fragments: string[];
  /** Always false: an original-research filter is a structured `kind`, never inferred from text. */
  originalOnly: boolean;
}

export type LexicalCombine = "any" | "all";

/** Concept clauses supplied by a trusted caller. Each clause lists equivalent spellings. */
export interface LexicalQuery {
  include: string[][];
  exclude?: string[][];
  combine?: LexicalCombine;
}

function clean(text: string): string {
  return text.trim();
}

/** Literal words and character pairs. No language-specific vocabulary. */
export function literalTerms(text: string): string[] {
  return [...matchTerms(text)];
}

/** All terms in a text, normalized. Used for relevance scoring, not for authorization. */
export function textTerms(text: string): string[] {
  return literalTerms(text);
}

/** A literal subject's terms. No synonym is generated. */
export function literalExpansion(text: string): TopicExpansion {
  const terms = literalTerms(clean(text));
  return {
    original: clean(text),
    terms,
    expanded: [],
    all: [...terms],
    phrases: [],
    fragments: [],
    originalOnly: false,
  };
}

/**
 * Tokenize a literal subject.
 *
 * Retained under its old name because the Library reader and associative recall still accept a
 * subject string. It is a tokenizer now: `expanded` is always empty.
 */
export function expandTopic(text: string): TopicExpansion {
  return literalExpansion(text);
}

/** Drop empty clauses and empty terms without rewriting what the caller supplied. */
export function clausesOf(value: readonly (readonly string[])[] | null | undefined): string[][] {
  if (!Array.isArray(value)) return [];
  const clauses: string[][] = [];
  for (const clause of value) {
    if (!Array.isArray(clause)) continue;
    const terms = clause
      .filter((term): term is string => typeof term === "string")
      .map((term) => term.normalize("NFKC").trim())
      .filter(Boolean);
    if (terms.length) clauses.push(terms);
  }
  return clauses;
}

/** True when a Latin term appears as a word, and a Han term as a substring. */
export function containsTerm(haystack: string, term: string): boolean {
  if (!term) return false;
  const hay = haystack.toLowerCase();
  const needle = term.toLowerCase();
  const word = (char: string | undefined) => !!char && ((char >= "a" && char <= "z") || (char >= "0" && char <= "9"));
  if (word(needle[0]) && word(needle.at(-1))) {
    for (let start = hay.indexOf(needle); start >= 0; start = hay.indexOf(needle, start + 1)) {
      if (!word(hay[start - 1]) && !word(hay[start + needle.length])) return true;
    }
    return false;
  }
  return hay.includes(needle);
}

/** How many distinct terms a text contains. */
export function matchCount(text: string, terms: readonly string[]): number {
  let count = 0;
  for (const term of terms) if (containsTerm(text, term)) count += 1;
  return count;
}

/** How many include clauses a text covers. A clause counts once, however many spellings match. */
export function matchedClauseCount(text: string, clauses: readonly (readonly string[])[]): number {
  let count = 0;
  for (const clause of clauses) {
    if (clause.some((term) => containsTerm(text, term))) count += 1;
  }
  return count;
}

/** True when the clauses the caller asked for occur in the text. */
export function matchesClauses(
  text: string,
  clauses: readonly (readonly string[])[],
  combine: LexicalCombine = "any",
): boolean {
  if (!clauses.length) return true;
  const matched = matchedClauseCount(text, clauses);
  return combine === "all" ? matched === clauses.length : matched > 0;
}

/** True when any exclusion clause occurs in the text. An exclusion always wins. */
export function excludedBy(text: string, clauses: readonly (readonly string[])[] | undefined): boolean {
  if (!clauses?.length) return false;
  return clauses.some((clause) => clause.some((term) => containsTerm(text, term)));
}

/**
 * How much a text matches the literal subject. Complete forms are not special here: the caller
 * already chose the terms, so every distinct term counts once.
 */
export function subjectMatchScore(text: string, expansion: TopicExpansion): number {
  if (!text) return 0;
  let score = 0;
  const counted = new Set<string>();
  for (const phrase of expansion.phrases) {
    if (!phrase || counted.has(phrase)) continue;
    if (containsTerm(text, phrase)) {
      score += 4;
      counted.add(phrase);
    }
  }
  for (const term of expansion.all) {
    if (!term || counted.has(term) || expansion.fragments.includes(term)) continue;
    if (containsTerm(text, term)) score += 1;
  }
  return score;
}

/** A title reduced to a comparison key; never used to merge two different identifiers. */
export function normalizeTitle(title: string): string {
  return title.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "").trim();
}
