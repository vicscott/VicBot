import { parsePluginResult, type PluginResult } from '../plugin-result';
import type { PluginDefinition } from "../plugin-capabilities";
import { availableLatexCompilers, runLatexAction } from "./latex";
import { runConferenceAction } from "./conference";
import { runDocumentsAction } from "./documents";
import { professionalPluginInstalled } from "./install";
import type {
  ProfessionalAction,
  ProfessionalPlugin,
  ProfessionalPluginId,
  ProfessionalPluginView,
  ProfessionalResult,
  ProfessionalRunOptions,
  ProfessionalStatus,
} from "./types";
import { isProfessionalPluginId } from "./types";

/**
 * The professional plugin registry.
 *
 * This is a plugin-owned catalogue, separate from the model-facing capability catalogue so these
 * local file tools do not widen what a worker may do in ordinary conversation. The definitions use
 * the same install/status/action shape as `plugin-capabilities.ts`; an edition can register them
 * there with `professionalPluginDefinitions()` and dispatch through `runProfessionalAction`.
 *
 * Every action is gated on the plugin's install marker. `vic pro list` is the only command that
 * works before that explicit opt-in.
 */

export const PROFESSIONAL_VERSION = "1.0.0";

const latexActions: ProfessionalAction[] = [
  { id: "inspect", title: "Inspect a LaTeX project and name its main document", usage: "vic pro latex inspect <project> [--main file]", readOnly: true },
  { id: "compile", title: "Compile a LaTeX project without shell escape or a shell", usage: "vic pro latex compile <project> [--main file] [--out dir] [--compiler name]", readOnly: false },
  { id: "edit", title: "Preview or apply one exact source edit", usage: "vic pro latex edit <project> <file> --find <text> --replace <text> [--all] [--apply]", readOnly: false, note: "Without --apply the command only prints a diff." },
];

const conferenceActions: ProfessionalAction[] = [
  { id: "schedule", title: "Build a plan from talks, preferences, walking time and partial attendance", usage: "vic pro conference schedule <schedule.json> [--preferences prefs.json] [--out plan.json]", readOnly: false, note: "A plan file is written only when --out is supplied." },
  { id: "export", title: "Export a plan as an iCalendar file", usage: "vic pro conference export <plan.json> --out <calendar.ics>", readOnly: false, note: "An existing calendar file is never replaced." },
];

const documentActions: ProfessionalAction[] = [
  { id: "citations", title: "Validate citation keys and required bibliography fields", usage: "vic pro documents citations <document.tex> [--bib references.bib] [--strict]", readOnly: true },
  { id: "compare", title: "Compare two document versions and their citations", usage: "vic pro documents compare <old> <new> [--context n]", readOnly: true },
];

function status(id: ProfessionalPluginId): ProfessionalStatus {
  const installed = professionalPluginInstalled(id);
  if (!installed) {
    return { installed: false, configured: false, connected: false, missing: [`enable it with vic pro enable ${id}`], problem: null };
  }
  if (id === "latex") {
    const compilers = availableLatexCompilers();
    const configured = compilers.length > 0;
    return {
      installed,
      configured,
      connected: configured,
      missing: configured ? [] : ["install a TeX distribution (latexmk, pdflatex, xelatex or lualatex)"],
      problem: null,
    };
  }
  return { installed, configured: true, connected: true, missing: [], problem: null };
}

const plugins: ProfessionalPlugin[] = [
  {
    id: "latex",
    name: "LaTeX project",
    summary: "Inspect, compile and precisely edit a local LaTeX project without shell escape.",
    classes: ["tool"],
    keywords: ["latex", "tex", "pdflatex", "xelatex", "lualatex", "latexmk", "compile", "论文", "排版"],
    actions: latexActions,
    status: () => status("latex"),
    run: runLatexAction,
  },
  {
    id: "conference",
    name: "Conference scheduler",
    summary: "Choose talks by preference, respect walking time and partial attendance, and export a calendar.",
    classes: ["scheduler"],
    keywords: ["conference", "schedule", "talks", "session", "walking", "议程", "会议", "报告", "排期"],
    actions: conferenceActions,
    status: () => status("conference"),
    run: runConferenceAction,
  },
  {
    id: "documents",
    name: "Document tools",
    summary: "Validate citations against BibTeX and compare two document versions without writing either file.",
    classes: ["tool"],
    keywords: ["citation", "bibtex", "bibliography", "references", "diff", "document", "引用", "参考文献", "版本对比"],
    actions: documentActions,
    status: () => status("documents"),
    run: runDocumentsAction,
  },
];

const byId = new Map(plugins.map((plugin) => [plugin.id, plugin]));

export function professionalPlugins(): ProfessionalPluginView[] {
  return plugins.map((plugin) => ({
    id: plugin.id,
    name: plugin.name,
    summary: plugin.summary,
    classes: [...plugin.classes],
    keywords: [...plugin.keywords],
    status: plugin.status(),
    actions: plugin.actions.map((action) => ({ ...action })),
  }));
}

export function professionalPlugin(id: string): ProfessionalPlugin | null {
  return isProfessionalPluginId(id) ? byId.get(id) ?? null : null;
}

/**
 * Plugin-definition adapters for the host catalogue. They are intentionally not registered by this
 * module: the professional tools stay out of ordinary worker prompts until an edition decides to
 * expose them, and their write actions must never become automatic read actions.
 */
export function professionalPluginDefinitions(): PluginDefinition[] {
  return plugins.map((plugin) => ({
    id: plugin.id,
    name: plugin.name,
    summary: plugin.summary,
    classes: [...plugin.classes],
    keywords: [...plugin.keywords],
    status: () => plugin.status(),
    actions: plugin.actions.map((action) => ({ ...action })),
  }));
}

function failure(id: ProfessionalPluginId, action: string, message: string): ProfessionalResult {
  return {
    plugin: id,
    action,
    ok: false,
    text: message,
    data: null,
    artifacts: [],
    warnings: [],
    checks: [{ id: "run", ok: false, detail: message }],
  };
}

function withReceipt(result: ProfessionalResult): ProfessionalResult & {receipt: PluginResult} {
  const checks = result.checks.map(check => ({ ...check, detail: check.detail.slice(0, 2000) }));
  const incomplete = checks.some(check => !check.ok);
  const receipt = parsePluginResult({
    status: !result.ok ? 'failed' : incomplete ? 'partial' : 'success',
    artifacts: result.artifacts,
    evidence: checks.map(check => `${check.id}: ${check.detail}`.slice(0, 2000)),
    checks,
    missingInputs: [],
    warnings: result.warnings.slice(0, 100).map(warning => warning.slice(0, 2000)),
  });
  if (!receipt) throw Error(`Invalid ${result.plugin} ${result.action} receipt`);
  return {...result, receipt};
}

/** The one runner. Install state and the action allowlist are rechecked before any domain work. */
export async function runProfessionalAction(id: string, actionId: string, args: string[], options: ProfessionalRunOptions = {}): Promise<ProfessionalResult & {receipt: PluginResult}> {
  const plugin = professionalPlugin(id);
  if (!plugin) throw new Error(`unknown professional plugin: ${id}`);
  if (!plugin.actions.some((action) => action.id === actionId)) throw new Error(`${id} has no action "${actionId}"`);
  if (!professionalPluginInstalled(plugin.id)) {
    return withReceipt(failure(plugin.id, actionId, `The ${plugin.name} plugin is not installed. Enable it with: vic pro enable ${plugin.id}`));
  }
  try {
    return withReceipt(await plugin.run(actionId, args, options));
  } catch (error) {
    return withReceipt(failure(plugin.id, actionId, (error as Error).message || 'Plugin failed'));
  }
}
