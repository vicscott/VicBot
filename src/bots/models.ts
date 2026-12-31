import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { piAgentDir } from "../harness/pi";
import { harnesses } from "../harness/registry";
import type { Manifest, ServeRole } from "../harness/types";
import { RESIDENT_BOTS, bot, botForRun, modelProfiles, type BotId, type ModelProfile } from "./spec";

/**
 * One model-selection entry for every bot.
 *
 * The precedence is deliberately tiny and stated once: an explicit model on the task, then the
 * bot's own choice, then the shared choice for its model profile, then the engine's existing
 * default. Nothing here decides a harness or a budget; it only answers what model the work wants.
 *
 * A reference is either `provider/model` or a bare model id. A bare id is accepted because a Pi
 * deployment with one provider has no ambiguity. The SDK worker refuses an ambiguous bare id and
 * names the candidates; the CLI path leaves that choice to Pi and records what it reports.
 */

export interface ModelReference {
  provider: string | null;
  id: string;
  /** Canonical spelling: `provider/id` when a provider was given, otherwise `id`. */
  ref: string;
}

export type ModelSource = "task" | "bot" | "profile" | "default";

export type ModelStateScope = "bot" | "profile" | "all";

export interface ModelState {
  bots: Partial<Record<BotId, string>>;
  profiles: Partial<Record<ModelProfile, string>>;
}

export class ModelStateError extends Error {}

function home(): string {
  return process.env.VICBOT_HOME ?? join(homedir(), ".vicbot");
}

function file(): string {
  return process.env.VICBOT_MODEL_STATE ?? join(home(), "model-state.json");
}

const BOT_IDS = new Set<string>(['librarian',...RESIDENT_BOTS.map((spec) => spec.id)]);
const PROFILE_IDS = new Set<string>(modelProfiles().map((entry) => entry.profile));
const PROVIDER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_REFERENCE = 200;
const MAX_PROVIDER = 64;
const MAX_MODEL = 160;

function emptyState(): ModelState {
  return { bots: {}, profiles: {} };
}

/** Parses and normalises one model reference. Never performs IO and never reads a credential. */
export function parseModelReference(text: string): { ok: true; reference: ModelReference } | { ok: false; problem: string } {
  const raw = text.trim();
  if (!raw) return { ok: false, problem: "the model is empty" };
  if (raw.length > MAX_REFERENCE) return { ok: false, problem: `the model is longer than ${MAX_REFERENCE} characters` };
  if (/[\u0000-\u001f\u007f]/.test(raw)) return { ok: false, problem: "the model contains a control character" };
  const slash = raw.indexOf("/");
  if (slash === -1) {
    if (/\s/.test(raw)) return { ok: false, problem: "the model id contains whitespace" };
    if (raw.length > MAX_MODEL) return { ok: false, problem: `the model id is longer than ${MAX_MODEL} characters` };
    return { ok: true, reference: { provider: null, id: raw, ref: raw } };
  }
  const provider = raw.slice(0, slash);
  const id = raw.slice(slash + 1);
  if (!provider || !id) return { ok: false, problem: "use provider/model or a bare model id" };
  if (provider.length > MAX_PROVIDER || !PROVIDER.test(provider)) return { ok: false, problem: `"${provider}" is not a valid provider id` };
  if (/\s/.test(id)) return { ok: false, problem: "the model id contains whitespace" };
  if (id.length > MAX_MODEL) return { ok: false, problem: `the model id is longer than ${MAX_MODEL} characters` };
  return { ok: true, reference: { provider, id, ref: `${provider}/${id}` } };
}

/** Throws a message an API caller can act on; used where a bad value must stop the write. */
export function normalizeModelReference(text: string): string {
  const parsed = parseModelReference(text);
  if (!parsed.ok) throw new Error(parsed.problem);
  return parsed.reference.ref;
}

/** Reads the person's model choices. A missing file means "no choice", never a failure. */
export function readModelState(): ModelState {
  let raw: string;
  try {
    raw = readFileSync(file(), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
    throw new ModelStateError("model state could not be read");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ModelStateError("model state is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new ModelStateError("model state is not an object");
  const record = parsed as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "bots" && key !== "profiles") throw new ModelStateError(`model state has unknown field ${key}`);
  }
  const readSection = <T extends string>(value: unknown, allowed: Set<string>, kind: string): Partial<Record<T, string>> => {
    if (value === undefined) return {};
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new ModelStateError(`model state ${kind} choices are not an object`);
    const out: Partial<Record<T, string>> = {};
    for (const [id, reference] of Object.entries(value as Record<string, unknown>)) {
      if (!allowed.has(id)) throw new ModelStateError(`model state names an unknown ${kind} ${id}`);
      if (typeof reference !== "string") throw new ModelStateError(`model state ${kind} ${id} is not text`);
      const parsedReference = parseModelReference(reference);
      if (!parsedReference.ok) throw new ModelStateError(`model state ${kind} ${id} is invalid: ${parsedReference.problem}`);
      out[id as T] = parsedReference.reference.ref;
    }
    return out;
  };
  return {
    bots: readSection<BotId>(record.bots, BOT_IDS, "bot"),
    profiles: readSection<ModelProfile>(record.profiles, PROFILE_IDS, "profile"),
  };
}

/** The run path must not fail because a settings file was edited by hand; it reports the problem. */
export function readModelStateForRun(): { state: ModelState; problem: string | null } {
  try {
    return { state: readModelState(), problem: null };
  } catch (err) {
    return { state: emptyState(), problem: `model settings could not be read (${(err as Error).message}); each bot uses its engine default` };
  }
}

function writeModelState(state: ModelState): void {
  const path = file();
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  const bots = Object.fromEntries(Object.entries(state.bots).sort(([a], [b]) => a.localeCompare(b)));
  const profiles = Object.fromEntries(Object.entries(state.profiles).sort(([a], [b]) => a.localeCompare(b)));
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(tmp, `${JSON.stringify({ bots, profiles }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, path);
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {}
    throw new ModelStateError("model state could not be written");
  }
}

export function setModelPreference(scope: ModelStateScope, id: string, model: string | null): ModelState {
  if (scope !== "bot" && scope !== "profile" && scope !== "all") throw new Error("unknown model scope");
  const state = readModelState();
  if (scope === "all") {
    // A single atomic write keeps all roles on the same generation. Leave bots
    // inheriting so later profile edits work, including legacy extraction settings.
    if (id !== "all") throw new Error("expected all as the model target");
    const ref = model?.trim() ? normalizeModelReference(model) : null;
    if (ref && !modelCatalog().providers.some(p => p.models.some(m => `${p.id}/${m.id}` === ref))) {
      throw new Error("Choose a model from the current host catalog.");
    }
    const next: ModelState = { bots: {}, profiles: ref ? Object.fromEntries([...PROFILE_IDS].map(key => [key, ref])) : {} };
    writeModelState(next);
    return next;
  }
  if (scope === "bot" && !BOT_IDS.has(id)) throw new Error("unknown bot");
  if (scope === "profile" && !PROFILE_IDS.has(id)) throw new Error("unknown model profile");
  const normalized = model === null || model.trim() === "" ? null : normalizeModelReference(model);
  const section = scope === "bot" ? state.bots : state.profiles;
  const current = (section as Record<string, string | undefined>)[id] ?? null;
  if (current === normalized) return state;
  if (normalized === null) delete (section as Record<string, string | undefined>)[id];
  else (section as Record<string, string>)[id] = normalized;
  writeModelState(state);
  return state;
}

export interface ModelSelection {
  bot: BotId;
  profile: ModelProfile;
  /** The task's explicit request, when it parsed. */
  requested: ModelReference | null;
  /** The persisted bot/profile choice, independently of an explicit request. */
  configured: ModelReference | null;
  selected: ModelReference | null;
  source: ModelSource;
  /** A bad stored value or task request, reported instead of being applied. */
  problem: string | null;
}

/**
 * Resolves the one selection, in order: task, bot, profile, engine default.
 *
 * `state` is passed by the settings view after a strict read and by the run path after a safe one.
 * A malformed stored value is reported and skipped; selecting a different model than the person
 * wrote would be worse than using the engine's own default and saying so.
 */
export function resolveModelSelection(
  opts: { bot: BotId; profile?: ModelProfile; explicit?: string | null },
  state: ModelState = readModelState(),
): ModelSelection {
  const spec = bot(opts.bot);
  const profile = opts.profile ?? spec.profile;
  let problem: string | null = null;
  let requested: ModelReference | null = null;
  if (opts.explicit) {
    const parsed = parseModelReference(opts.explicit);
    if (parsed.ok) requested = parsed.reference;
    else problem = `the task's model request is invalid (${parsed.problem}); it was ignored`;
  }
  const readChoice = (value: string | undefined, label: string): ModelReference | null => {
    if (!value) return null;
    const parsed = parseModelReference(value);
    if (parsed.ok) return parsed.reference;
    problem = `${label} model choice is invalid (${parsed.problem}); it was ignored`;
    return null;
  };
  const botChoice = readChoice(state.bots[spec.id] ?? (profile==='extraction'?state.bots.librarian:undefined), "the bot");
  const profileChoice = botChoice ? null : readChoice(state.profiles[profile], `the ${profile} profile`);
  const configured = botChoice ?? profileChoice;
  const source: ModelSource = requested ? "task" : botChoice ? "bot" : profileChoice ? "profile" : "default";
  return { bot: spec.id, profile, requested, configured, selected: requested ?? configured, source, problem };
}

export interface ModelRunChoice extends ModelSelection {
  /** The model handed to the harness; null when no selection exists or the harness cannot take one. */
  effective: ModelReference | null;
  /** Whether this harness accepts a provider/model selection at all. */
  supported: boolean;
  /** Why the effective model differs from the selection. Reported, never hidden. */
  limitation: string | null;
}

export function harnessAcceptsModel(manifest: Pick<Manifest, "capabilities">): boolean {
  return manifest.capabilities.model === true;
}

/**
 * Applies a selection to the harness that will actually run.
 *
 * A harness that cannot choose a model is not given one and is not reported as using it. The
 * limitation is carried to the run record and the settings view, because "selected" and "used"
 * are different facts.
 */
export function applyModelToHarness(selection: ModelSelection, manifest: Pick<Manifest, "id" | "name" | "capabilities">): ModelRunChoice {
  const supported = harnessAcceptsModel(manifest);
  if (!supported) {
    return {
      ...selection,
      effective: null,
      supported,
      limitation: selection.selected
        ? `${manifest.name || manifest.id} does not accept a model selection; the run uses its own default model`
        : null,
    };
  }
  return { ...selection, effective: selection.selected, supported, limitation: selection.problem };
}

/** The unified entry the engine and the Settings view both use. */
export function modelForRun(opts: {
  taskRole: string;
  serveRole: ServeRole;
  explicit?: string | null;
  harness: Pick<Manifest, "id" | "name" | "capabilities">;
}): ModelRunChoice {
  const spec = botForRun(opts.taskRole, opts.serveRole);
  const { state, problem } = readModelStateForRun();
  const selection = resolveModelSelection({ bot: spec.id, profile: spec.profile, explicit: opts.explicit }, state);
  const problems = [selection.problem, problem].filter((entry): entry is string => !!entry);
  const application = applyModelToHarness({ ...selection, problem: problems.length ? problems.join("; ") : null }, opts.harness);
  // Pi's SDK worker uses in-memory settings. Pass the displayed deployment
  // default explicitly so inheritance also pins the resume key to that model.
  if (opts.harness.id === "pi" && application.supported && !application.selected) {
    const defaults = piModelDefaults();
    if (defaults.ref) {
      const parsed = parseModelReference(defaults.ref);
      if (parsed.ok) return { ...application, effective: parsed.reference };
      return { ...application, limitation: [application.limitation, `invalid Pi default: ${parsed.problem}`].filter(Boolean).join("; ") };
    }
  }
  return application;
}

export interface ModelCatalogModel {
  id: string;
  name: string | null;
}

export interface ModelCatalogProvider {
  id: string;
  name: string;
  models: ModelCatalogModel[];
}

export interface ModelCatalog {
  /** A stable label for where the list came from; never an absolute user path. */
  source: string | null;
  problem: string | null;
  providers: ModelCatalogProvider[];
}

export interface ModelDefaults {
  provider: string | null;
  model: string | null;
  /** `provider/model` when both are configured, otherwise null. */
  ref: string | null;
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * The deployment's Pi model catalog, read from its agent directory.
 *
 * This is the same `models.json` Pi itself reads, so the Settings list and the run agree. It is
 * parsed here rather than loaded through ModelRuntime because the daemon must not read `auth.json`
 * or resolve credentials just to show a list. Credential-shaped fields are ignored and never
 * returned; only provider id/name and model id/name are kept.
 */
export function modelCatalog(): ModelCatalog {
  let raw: string;
  const path = join(piAgentDir(), "models.json");
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { source: null, problem: null, providers: [] };
    return { source: "Pi agent models.json", problem: "models.json could not be read", providers: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { source: "Pi agent models.json", problem: "models.json is not valid JSON", providers: [] };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { source: "Pi agent models.json", problem: "models.json is not an object", providers: [] };
  }
  const providersRaw = (parsed as Record<string, unknown>).providers;
  if (providersRaw !== undefined && (!providersRaw || typeof providersRaw !== "object" || Array.isArray(providersRaw))) {
    return { source: "Pi agent models.json", problem: "models.json providers is not an object", providers: [] };
  }
  const providers: ModelCatalogProvider[] = [];
  for (const [id, value] of Object.entries((providersRaw as Record<string, unknown> | undefined) ?? {})) {
    if (!id || !value || typeof value !== "object" || Array.isArray(value)) continue;
    const entry = value as Record<string, unknown>;
    const name = typeof entry.name === "string" && entry.name.trim() ? entry.name : id;
    const models = Array.isArray(entry.models) ? entry.models : [];
    const list: ModelCatalogModel[] = [];
    for (const model of models) {
      if (!model || typeof model !== "object" || Array.isArray(model)) continue;
      const item = model as Record<string, unknown>;
      if (typeof item.id !== "string" || !item.id.trim() || !PROVIDER.test(id) || !parseModelReference(`${id}/${item.id.trim()}`).ok) continue;
      list.push({
        id: item.id.trim(),
        name: typeof item.name === "string" && item.name.trim() ? item.name : null,
      });
    }
    list.sort((a, b) => a.id.localeCompare(b.id));
    if (list.length) providers.push({ id, name, models: list });
  }
  providers.sort((a, b) => a.name.localeCompare(b.name));
  return { source: "Pi agent models.json", problem: null, providers };
}

/** Pi's configured startup model, shown as the inherited default. Settings holds no credentials. */
export function piModelDefaults(): ModelDefaults {
  const value = readJson(join(piAgentDir(), "settings.json"));
  if (!value || typeof value !== "object" || Array.isArray(value)) return { provider: null, model: null, ref: null };
  const record = value as Record<string, unknown>;
  const provider = typeof record.defaultProvider === "string" && record.defaultProvider.trim() ? record.defaultProvider.trim() : null;
  const model = typeof record.defaultModel === "string" && record.defaultModel.trim() ? record.defaultModel.trim() : null;
  return { provider, model, ref: provider && model ? `${provider}/${model}` : model };
}

export interface ModelBotView {
  id: BotId;
  name: string;
  profile: ModelProfile;
  configured: string | null;
  effective: { model: string | null; source: ModelSource; inheritedFrom: string | null };
}

export interface ModelProfileView {
  profile: ModelProfile;
  use: string;
  configured: string | null;
  effective: string | null;
}

export interface ModelSettingsView {
  selection: { bots: Record<string, string>; profiles: Record<string, string> };
  bots: ModelBotView[];
  profiles: ModelProfileView[];
  catalog: ModelCatalog;
  defaults: ModelDefaults;
  harnesses: { acceptsModel: string[]; ownDefault: string[] };
}

/**
 * The Settings view. A strict read here is intentional: a broken file must surface an error rather
 * than look like "no choices", because the person is about to edit that file through this screen.
 */
export function modelSettingsView(): ModelSettingsView {
  const state = readModelState();
  const defaults = piModelDefaults();
  const installed = harnesses();
  return {
    selection: { bots: { ...state.bots }, profiles: { ...state.profiles } },
    bots: RESIDENT_BOTS.map((spec) => {
      const selection = resolveModelSelection({ bot: spec.id }, state);
      return {
        id: spec.id,
        name: spec.name,
        profile: spec.profile,
        configured: state.bots[spec.id] ?? null,
        effective: {
          model: selection.selected?.ref ?? defaults.ref,
          source: selection.source,
          inheritedFrom: selection.source === "profile" ? spec.profile : null,
        },
      };
    }),
    profiles: modelProfiles().map((entry) => ({
      profile: entry.profile,
      use: entry.use,
      configured: state.profiles[entry.profile] ?? null,
      effective: state.profiles[entry.profile] ?? defaults.ref,
    })),
    catalog: modelCatalog(),
    defaults,
    harnesses: {
      acceptsModel: installed.filter((h) => harnessAcceptsModel(h.manifest)).map((h) => h.manifest.id),
      ownDefault: installed.filter((h) => !harnessAcceptsModel(h.manifest)).map((h) => h.manifest.id),
    },
  };
}
