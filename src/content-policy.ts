import { dirname, join } from "node:path";
import { HOME } from "./config";
import { readJson, writeJson, ensureConnectorDir } from "./connector-store";
import { readXhsPluginPrefs } from "./social/xhs-settings";
import type { ReadingSourceKind } from "./reading-source";

/** How one content reader handles a newly arrived share. */
export type ContentPolicyMode = "inherit" | "auto" | "manual" | "disabled";

/** The mode the host actually applies after the override, policy and channel layers are resolved. */
export type EffectiveContentMode = Exclude<ContentPolicyMode, "inherit">;

/** Which layer decided the effective mode. Shown beside the value so a setting is never a guess. */
export type ContentPolicySource =
  | "plugin-override"
  | "plugin-setting"
  | "policy"
  | "channel"
  | "environment"
  | "default";

export type ContentPolicyReader = "wechat-article" | "xiaohongshu" | "x" | "web";

export interface ContentPolicyReaderView {
  id: ContentPolicyReader;
  kinds: ReadingSourceKind[];
  /** True for a marketplace plugin; false for a reader that ships with the core. */
  plugin: boolean;
  /** The plugin's own override, or inherit when it follows the default. */
  override: ContentPolicyMode;
  /** The override came from the pre-policy plugin setting, not from this policy file. */
  legacy: boolean;
  effective: EffectiveContentMode;
  source: ContentPolicySource;
}

export interface ContentPolicyView {
  version: 1;
  /** The default for every reader that inherits. `inherit` preserves each channel's own setting. */
  mode: ContentPolicyMode;
  readers: ContentPolicyReaderView[];
}

export interface ContentPolicyPatch {
  mode?: ContentPolicyMode;
  readers?: Partial<Record<ContentPolicyReader, ContentPolicyMode>>;
}

export interface ContentReadingDecision {
  reader: ContentPolicyReader;
  override: ContentPolicyMode;
  legacy: boolean;
  effective: EffectiveContentMode;
  source: ContentPolicySource;
  /** True only for automatic reading; an explicit read is still possible under `manual`. */
  auto: boolean;
  /** False under `disabled`, where neither an automatic nor an explicit read may start. */
  allowed: boolean;
}

interface StoredContentPolicy {
  version: 1;
  mode: ContentPolicyMode;
  readers: Partial<Record<ContentPolicyReader, ContentPolicyMode>>;
}

const MODES: readonly ContentPolicyMode[] = ["inherit", "auto", "manual", "disabled"];
const READERS: readonly { id: ContentPolicyReader; kinds: ReadingSourceKind[]; plugin: boolean }[] = [
  { id: "wechat-article", kinds: ["wechat-article"], plugin: false },
  { id: "web", kinds: ["web", "pdf"], plugin: false },
  { id: "xiaohongshu", kinds: ["xiaohongshu"], plugin: true },
  { id: "x", kinds: ["x"], plugin: true },
];

export function isContentPolicyMode(value: unknown): value is ContentPolicyMode {
  return typeof value === "string" && (MODES as readonly string[]).includes(value);
}

export function contentReaderOf(kind: ReadingSourceKind): ContentPolicyReader {
  return kind === "pdf" ? "web" : kind;
}

function isContentReader(value: string): value is ContentPolicyReader {
  return READERS.some((entry) => entry.id === value);
}

/** A test or an operator can point the policy file at another home; production uses VICBOT_HOME. */
function policyPath(): string {
  return process.env.VICBOT_CONTENT_POLICY?.trim() || join(HOME, "content-policy.json");
}

function normalizeReaders(raw: unknown): Partial<Record<ContentPolicyReader, ContentPolicyMode>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const readers: Partial<Record<ContentPolicyReader, ContentPolicyMode>> = {};
  for (const [id, mode] of Object.entries(raw)) {
    if (isContentReader(id) && isContentPolicyMode(mode)) readers[id] = mode;
  }
  return readers;
}

function readStoredPolicy(): StoredContentPolicy {
  const raw = readJson<Record<string, unknown>>(policyPath(), {});
  return {
    version: 1,
    mode: isContentPolicyMode(raw.mode) ? raw.mode : "inherit",
    readers: normalizeReaders(raw.readers),
  };
}

/**
 * The pre-policy Xiaohongshu switch was an explicit choice. It remains an override until this
 * policy file names that reader, so an existing person keeps the behaviour they chose.
 */
function legacyOverride(reader: ContentPolicyReader): ContentPolicyMode | null {
  if (reader !== "xiaohongshu") return null;
  const prefs = readXhsPluginPrefs();
  if (prefs.autoRead === true) return "auto";
  if (prefs.autoRead === false) return "manual";
  return null;
}

function environmentAuto(reader: ContentPolicyReader): boolean {
  const on = (name: string): boolean => /^(?:1|true|yes|on)$/i.test(process.env[name]?.trim() ?? "");
  if (reader === "xiaohongshu") return on("VICBOT_XHS_READ_SHARES");
  if (reader === "wechat-article" || reader === "web") return on("VICBOT_WECOM_READ_ARTICLES");
  return false;
}

/**
 * Resolve one reader's effective policy.
 *
 * Precedence is deliberate: an explicit plugin override is the person's most specific decision; the
 * default policy is next; the channel's own reading setting is the compatibility layer; the
 * environment is the operator default; and `manual` is what remains. A channel passes its setting
 * only when it has one, so a host-wide policy can still unify every door.
 */
export function resolveContentReading(
  kind: ReadingSourceKind,
  context: { channel?: { auto: boolean; source?: "channel" | "environment" } } = {},
): ContentReadingDecision {
  const reader = contentReaderOf(kind);
  const stored = readStoredPolicy();
  const configured = Object.hasOwn(stored.readers, reader);
  let override: ContentPolicyMode = configured ? stored.readers[reader]! : "inherit";
  let legacy = false;
  if (!configured) {
    const old = legacyOverride(reader);
    if (old) {
      override = old;
      legacy = true;
    }
  }
  let effective: EffectiveContentMode;
  let source: ContentPolicySource;
  if (override !== "inherit") {
    effective = override;
    source = legacy ? "plugin-setting" : "plugin-override";
  } else if (stored.mode !== "inherit") {
    effective = stored.mode;
    source = "policy";
  } else if (context.channel) {
    effective = context.channel.auto ? "auto" : "manual";
    source = context.channel.source ?? "channel";
  } else if (environmentAuto(reader)) {
    effective = "auto";
    source = "environment";
  } else {
    effective = "manual";
    source = "default";
  }
  return {
    reader,
    override,
    legacy,
    effective,
    source,
    auto: effective === "auto",
    allowed: effective !== "disabled",
  };
}

export function contentPolicyView(): ContentPolicyView {
  const stored = readStoredPolicy();
  return {
    version: 1,
    mode: stored.mode,
    readers: READERS.map((entry) => {
      const decision = resolveContentReading(entry.kinds[0]!);
      return {
        id: entry.id,
        kinds: [...entry.kinds],
        plugin: entry.plugin,
        override: decision.override,
        legacy: decision.legacy,
        effective: decision.effective,
        source: decision.source,
      };
    }),
  };
}

/** Validate an API or settings patch. Unknown readers and modes are refused, not silently ignored. */
export function parseContentPolicyPatch(input: unknown): ContentPolicyPatch {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("expected a JSON object");
  const body = input as Record<string, unknown>;
  const patch: ContentPolicyPatch = {};
  if (body.mode !== undefined) {
    if (!isContentPolicyMode(body.mode)) throw new Error("mode must be inherit, auto, manual or disabled");
    patch.mode = body.mode;
  }
  if (body.readers !== undefined) {
    if (!body.readers || typeof body.readers !== "object" || Array.isArray(body.readers)) throw new Error("readers must be an object");
    const readers: Partial<Record<ContentPolicyReader, ContentPolicyMode>> = {};
    for (const [id, mode] of Object.entries(body.readers as Record<string, unknown>)) {
      if (!isContentReader(id)) throw new Error(`unknown content reader: ${id}`);
      if (!isContentPolicyMode(mode)) throw new Error(`${id} must be inherit, auto, manual or disabled`);
      readers[id] = mode;
    }
    if (!Object.keys(readers).length) throw new Error("readers must name at least one reader");
    patch.readers = readers;
  }
  if (patch.mode === undefined && patch.readers === undefined) throw new Error("expected mode or readers");
  return patch;
}

/** Write the default and the named overrides atomically; every unmentioned reader keeps its value. */
export function setContentPolicy(patch: ContentPolicyPatch): ContentPolicyView {
  const current = readStoredPolicy();
  const next: StoredContentPolicy = {
    version: 1,
    mode: patch.mode ?? current.mode,
    readers: { ...current.readers, ...patch.readers },
  };
  ensureConnectorDir(dirname(policyPath()));
  writeJson(policyPath(), next);
  return contentPolicyView();
}
