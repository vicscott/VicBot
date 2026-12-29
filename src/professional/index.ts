/**
 * The opt-in professional plugin lane.
 *
 * - `latex.ts` owns safe project paths, source edits and compiler invocation.
 * - `conference.ts` owns talk selection, walking time, partial attendance and calendar output.
 * - `citations.ts` and `document-diff.ts` own bibliography checks and version comparison.
 * - `registry.ts` is the install/status/action catalogue; `cli.ts` is the `vic pro` door.
 *
 * The modules do not import the engine, answer pipeline, templates or the store, and they never
 * register themselves in the worker-facing capability catalogue.
 */

export { professionalCommand } from "./cli";
export {
  availableLatexCompilers,
  buildLatexInvocation,
  compileLatex,
  editLatexFile,
  inspectLatexProject,
  parseLatexLog,
  resolveProjectPath,
  resolveProjectRoot,
  runLatexAction,
} from "./latex";
export type {
  LatexCompileOptions,
  LatexCompileResult,
  LatexDiagnostic,
  LatexEditOptions,
  LatexEditResult,
  LatexInvocation,
  LatexProjectInspection,
} from "./latex";
export {
  calendarForPlan,
  exportConferenceCalendar,
  formatClock,
  parseClock,
  parseConferenceInput,
  parseConferencePreferences,
  scheduleConference,
  walkingMinutes,
} from "./conference";
export type {
  AttendanceWindow,
  CalendarExport,
  ConferenceConflict,
  ConferenceInput,
  ConferencePlan,
  ConferencePreferences,
  ConferenceTalk,
  ScheduledTalk,
  WalkingSpec,
} from "./conference";
export { extractCitations, formatCitationReport, parseBibtex, validateCitations } from "./citations";
export type { BibEntry, CitationIssue, CitationReport, ExtractedCitation } from "./citations";
export { compareDocumentFiles, compareDocuments, unifiedDiff } from "./document-diff";
export type { DocumentComparison, DocumentDiffLine, DocumentHunk } from "./document-diff";
export { professionalPluginDir, professionalPluginInstalled, setProfessionalPluginInstalled } from "./install";
export {
  PROFESSIONAL_VERSION,
  professionalPlugin,
  professionalPluginDefinitions,
  professionalPlugins,
  runProfessionalAction,
} from "./registry";
export type {
  ProfessionalAction,
  ProfessionalCheck,
  ProfessionalPlugin,
  ProfessionalPluginId,
  ProfessionalPluginView,
  ProfessionalResult,
  ProfessionalRunOptions,
  ProfessionalStatus,
} from "./types";
export { PROFESSIONAL_PLUGIN_IDS, isProfessionalPluginId } from "./types";
