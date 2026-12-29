import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { allowOnly, numberFlag, parseArgs, requiredTextFlag, textFlag } from "./args";
import { unifiedDiff } from "./document-diff";
import { readTextFile, replaceTextFile } from "./io";
import type { ProfessionalResult, ProfessionalRunOptions } from "./types";

/**
 * The LaTeX project plugin.
 *
 * Three bounded actions:
 *
 * - `inspect` reads a project tree and names the main document; it writes nothing.
 * - `compile` runs one of a closed set of TeX compilers without a shell, with shell escape disabled,
 *   from the project root and into an owned build directory.
 * - `edit` previews an exact find/replace in one source file and writes only with `--apply`.
 *
 * Paths are resolved against the canonical project root, symlinked components are refused, and a
 * main-file name is never allowed to become a compiler option. The compile result keeps both the
 * compiler's diagnostics and the exact argument vector, so a failure can be explained without
 * re-running it.
 */

export const LATEX_COMPILERS = ["latexmk", "pdflatex", "xelatex", "lualatex"] as const;
export type LatexCompiler = (typeof LATEX_COMPILERS)[number];

const BUILD_OWNER = ".vicbot-latex.json";
const DEFAULT_OUTPUT = "build/vicbot";
const MAX_PROJECT_FILES = 2_000;
const MAX_DIAGNOSTICS = 100;
const MAX_COMPILER_OUTPUT = 16 * 1024;

const EDIT_EXTENSIONS = new Set([".tex", ".bib", ".sty", ".cls", ".ltx", ".dtx", ".md", ".txt"]);

export type CommandLookup = (command: string) => string | null;

export interface LatexFile {
  path: string;
  bytes: number;
  lines: number;
  hasDocumentClass: boolean;
}

export interface LatexProjectInspection {
  root: string;
  mainFile: string | null;
  documentCandidates: string[];
  files: LatexFile[];
  warnings: string[];
}

export interface LatexDiagnostic {
  severity: "error" | "warning" | "info";
  message: string;
  file: string | null;
  line: number | null;
  source: string | null;
}

export interface LatexInvocation {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
}

export interface LatexProcessResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type LatexRunner = (invocation: LatexInvocation) => Promise<LatexProcessResult>;

export interface LatexCompileOptions {
  mainFile?: string;
  outputDir?: string;
  compiler?: LatexCompiler;
  timeoutMs?: number;
  force?: boolean;
  runner?: LatexRunner;
  which?: CommandLookup;
}

export interface LatexCompileResult {
  ok: boolean;
  compiler: LatexCompiler;
  compilerPath: string;
  args: string[];
  cwd: string;
  mainFile: string;
  outputDir: string;
  pdfPath: string | null;
  logPath: string | null;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  diagnostics: LatexDiagnostic[];
  artifacts: string[];
  warnings: string[];
}

export interface LatexEditOptions {
  find: string;
  replace: string;
  all?: boolean;
  apply?: boolean;
}

export interface LatexEditResult {
  file: string;
  absolutePath: string;
  changed: boolean;
  replacements: number;
  beforeHash: string;
  afterHash: string;
  diff: string;
  applied: boolean;
}

function hasWindowsPrefix(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");
}

function lexicallyInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Resolve the project directory once, so every later path is checked against the real directory. */
export function resolveProjectRoot(project: string): string {
  const absolute = resolve(project);
  let stat;
  try {
    stat = statSync(absolute);
  } catch {
    throw new Error(`project directory does not exist: ${absolute}`);
  }
  if (!stat.isDirectory()) throw new Error(`project is not a directory: ${absolute}`);
  return realpathSync(absolute);
}

export interface ResolveProjectPathOptions {
  mustExist?: boolean;
  allowDirectory?: boolean;
}

/**
 * Resolve a relative project path without leaving the project.
 *
 * The check is lexical first and then walks each existing component, so a symlink inside the project
 * cannot redirect a read or a write outside it. Absolute paths, drive-letter paths and `..`
 * segments are refused before touching the filesystem.
 */
export function resolveProjectPath(root: string, candidate: string, options: ResolveProjectPathOptions = {}): string {
  if (!candidate || !candidate.trim()) throw new Error("a project-relative path is required");
  if (candidate.includes("\0")) throw new Error("a path cannot contain a NUL byte");
  if (isAbsolute(candidate) || hasWindowsPrefix(candidate)) throw new Error(`refusing an absolute path inside a project: ${candidate}`);
  if (candidate.split(/[\\/]+/).includes("..")) throw new Error(`refusing a path that leaves the project: ${candidate}`);
  const lexical = resolve(root, candidate);
  if (!lexicallyInside(root, lexical)) throw new Error(`refusing a path outside the project: ${candidate}`);
  const rel = relative(root, lexical);
  let current = root;
  if (rel) {
    for (const part of rel.split(sep)) {
      current = join(current, part);
      let stat;
      try {
        stat = lstatSync(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
        throw error;
      }
      if (stat.isSymbolicLink()) throw new Error(`refusing a path through a symbolic link: ${candidate}`);
      if (current !== lexical && !stat.isDirectory()) throw new Error(`refusing a path through a non-directory: ${candidate}`);
    }
  }
  if (options.mustExist) {
    let stat;
    try {
      stat = statSync(lexical);
    } catch {
      throw new Error(`project file does not exist: ${candidate}`);
    }
    if (options.allowDirectory ? !stat.isDirectory() : !stat.isFile()) {
      throw new Error(options.allowDirectory ? `not a directory: ${candidate}` : `not a regular file: ${candidate}`);
    }
  }
  return lexical;
}

function readBounded(path: string, maxBytes: number): string | null {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const data = readFileSync(path);
    if (data.subarray(0, 4096).includes(0)) return null;
    return data.toString("utf8");
  } catch {
    return null;
  }
}

function listTexFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 8 || out.length >= MAX_PROJECT_FILES) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= MAX_PROJECT_FILES) return;
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const absolute = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(absolute, depth + 1);
        continue;
      }
      if (entry.isFile() && entry.name.toLowerCase().endsWith(".tex")) out.push(absolute);
    }
  };
  walk(root, 0);
  return out.sort();
}

/** Scan the project without following symlinks; generated and dependency directories are skipped. */
export function inspectLatexProject(project: string): LatexProjectInspection {
  const root = resolveProjectRoot(project);
  const files: LatexFile[] = [];
  const candidates: string[] = [];
  for (const absolute of listTexFiles(root)) {
    const content = readBounded(absolute, 1024 * 1024);
    if (content === null) continue;
    const hasDocumentClass = /\\documentclass\b/.test(content);
    const relativePath = relative(root, absolute).split(sep).join("/");
    files.push({
      path: relativePath,
      bytes: statSync(absolute).size,
      lines: content === "" ? 0 : content.split(/\r\n|\r|\n/).length,
      hasDocumentClass,
    });
    if (hasDocumentClass) candidates.push(relativePath);
  }
  const warnings: string[] = [];
  const rootMain = candidates.find((path) => path === "main.tex") ?? null;
  const mainFile = rootMain ?? (candidates.length === 1 ? candidates[0]! : null);
  if (!files.length) warnings.push("no .tex files were found in this project");
  else if (!candidates.length) warnings.push("no .tex file contains \\documentclass");
  else if (!mainFile) warnings.push(`several files contain \\documentclass: ${candidates.join(", ")}; pass --main`);
  for (const file of files) {
    const content = readBounded(join(root, file.path), 1024 * 1024) ?? "";
    if (/\\write18\b|\\ShellEscape\b|\\input\s*\|/.test(content)) {
      warnings.push(`${file.path} uses a shell-escape construct; compilation still passes -no-shell-escape and refuses to enable it`);
    }
  }
  return { root, mainFile, documentCandidates: candidates, files, warnings };
}

function requireMainFile(root: string, mainFile: string | undefined, candidates: string[]): string {
  if (mainFile) {
    const absolute = resolveProjectPath(root, mainFile, { mustExist: true });
    if (!absolute.toLowerCase().endsWith(".tex")) throw new Error("the main file must end in .tex");
    if (basename(absolute).startsWith("-")) throw new Error("the main file name cannot start with '-'");
    return relative(root, absolute).split(sep).join("/");
  }
  const chosen = candidates.find((path) => path === "main.tex") ?? (candidates.length === 1 ? candidates[0] : undefined);
  if (!chosen) {
    throw new Error(candidates.length ? `several main documents match: ${candidates.join(", ")}; pass --main` : "no .tex file with \\documentclass was found; pass --main");
  }
  return chosen;
}

export function availableLatexCompilers(which: CommandLookup = (command) => Bun.which(command)): LatexCompiler[] {
  return LATEX_COMPILERS.filter((compiler) => !!which(compiler));
}

function resolveCompiler(compiler: LatexCompiler | undefined, which: CommandLookup): { name: LatexCompiler; path: string } {
  if (compiler && !(LATEX_COMPILERS as readonly string[]).includes(compiler)) throw new Error(`unsupported LaTeX compiler: ${compiler}`);
  const order = compiler ? [compiler] : [...LATEX_COMPILERS];
  for (const name of order) {
    const found = which(name);
    if (found) return { name, path: found };
  }
  throw new Error(compiler ? `${compiler} was not found on PATH` : "no LaTeX compiler was found on PATH (tried latexmk, pdflatex, xelatex and lualatex)");
}

/**
 * A compiler argument vector. It never carries user-provided options and always disables shell
 * escape, including when a system `latexmkrc` asks for it.
 */
export function buildLatexInvocation(compiler: LatexCompiler, mainFile: string, outputDir: string): string[] {
  if (!(LATEX_COMPILERS as readonly string[]).includes(compiler)) throw new Error(`unsupported LaTeX compiler: ${compiler}`);
  if (mainFile.startsWith("-") || outputDir.startsWith("-")) throw new Error("compiler paths cannot start with '-'");
  const common = ["-interaction=nonstopmode", "-halt-on-error", "-file-line-error", "-no-shell-escape"];
  const args = compiler === "latexmk"
    ? ["-norc", "-pdf", ...common, `-outdir=${outputDir}`, mainFile]
    : [...common, `-output-directory=${outputDir}`, mainFile];
  assertNoShellEscape(args);
  return args;
}

export function assertNoShellEscape(args: string[]): void {
  for (const arg of args) {
    if (/^-{1,2}(?:shell-escape|enable-write18)$/.test(arg)) throw new Error("shell escape must stay disabled");
  }
}

function latexEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "USERPROFILE", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "SOURCE_DATE_EPOCH", "SYSTEMROOT", "WINDIR"]) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  // Web2C's paranoid mode refuses absolute input/output names and `..` components. The compiler's
  // own output-directory stays relative, so it still works.
  env.openin_any = "p";
  env.openout_any = "p";
  return env;
}

export const runLatexProcess: LatexRunner = async (invocation) => {
  const child = Bun.spawn([invocation.command, ...invocation.args], {
    cwd: invocation.cwd,
    env: invocation.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      child.kill("SIGKILL");
    } catch {
      // The process may already have exited.
    }
  }, invocation.timeoutMs);
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const exitCode = await child.exited;
  clearTimeout(timer);
  const clip = (text: string): string => {
    const clean = text.replace(/\u0000/g, "");
    return clean.length > MAX_COMPILER_OUTPUT ? clean.slice(-MAX_COMPILER_OUTPUT) : clean;
  };
  return { exitCode, stdout: clip(stdout), stderr: clip(stderr), timedOut };
};

function lineAt(path: string, line: number | null): string | null {
  if (!line || line < 1) return null;
  const content = readBounded(path, 1024 * 1024);
  if (content === null) return null;
  const lines = content.split(/\r\n|\r|\n/);
  const value = lines[line - 1];
  return value === undefined ? null : value.trim().slice(0, 300) || null;
}

function severityOf(message: string): "error" | "warning" | "info" {
  if (/warning|overfull|underfull|missing character|float\(s\) lost/i.test(message)) return "warning";
  return "error";
}

/** Parse the useful parts of a `.log`; LaTeX's log is noisy, so duplicate lines are folded. */
export function parseLatexLog(log: string, root: string, mainFile: string): LatexDiagnostic[] {
  const diagnostics: LatexDiagnostic[] = [];
  const seen = new Set<string>();
  let currentFile = mainFile;
  let lastLine: number | null = null;
  const add = (severity: "error" | "warning" | "info", message: string, file: string | null, line: number | null): void => {
    const clean = message.replace(/\s+/g, " ").trim().slice(0, 500);
    if (!clean) return;
    const key = `${severity}|${file ?? ""}|${line ?? ""}|${clean}`;
    if (seen.has(key)) return;
    seen.add(key);
    let absolute: string | null = null;
    if (file) {
      try {
        absolute = resolveProjectPath(root, file, {});
      } catch {
        absolute = null;
      }
    }
    diagnostics.push({
      severity,
      message: clean,
      file,
      line,
      source: absolute ? lineAt(absolute, line) : null,
    });
  };
  const lines = log.split(/\r\n|\r|\n/);
  for (let i = 0; i < lines.length && diagnostics.length < MAX_DIAGNOSTICS * 2; i++) {
    const raw = lines[i]!;
    const opened = /\(([^()\s]+\.(?:tex|sty|cls|bib|ltx))/.exec(raw);
    if (opened) currentFile = opened[1]!;
    const location = /^(.+?\.(?:tex|sty|cls|bib|ltx)):(\d+):\s*(.+)$/.exec(raw);
    if (location) {
      const file = location[1]!;
      const line = Number(location[2]);
      const message = location[3]!;
      add(severityOf(message), message, file, line);
      continue;
    }
    if (/^!/.test(raw)) {
      let line: number | null = null;
      for (let j = i + 1; j < Math.min(lines.length, i + 6); j++) {
        const match = /^l\.(\d+)\s*(.*)$/.exec(lines[j]!.trim());
        if (match) {
          line = Number(match[1]);
          break;
        }
      }
      add("error", raw.replace(/^!\s*/, ""), currentFile, line);
      continue;
    }
    const warning = /^(?:LaTeX|Package\s+\S+|Class\s+\S+)\s+Warning:\s*(.+?)(?:\s+on input line\s+(\d+))?\.?$/.exec(raw.trim());
    if (warning) {
      add("warning", warning[1]!, currentFile, warning[2] ? Number(warning[2]) : null);
      continue;
    }
    const box = /^(Overfull|Underfull)\s+\\[hv]box.*?(?:at lines?\s+(\d+))?/.exec(raw.trim());
    if (box) {
      add("warning", raw.trim(), currentFile, box[2] ? Number(box[2]) : lastLine);
      continue;
    }
    const missing = /^Missing character:\s*(.+?)(?:\s+at line\s+(\d+))?/.exec(raw.trim());
    if (missing) add("warning", raw.trim(), currentFile, missing[2] ? Number(missing[2]) : lastLine);
    const number = /at lines?\s+(\d+)/.exec(raw);
    if (number) lastLine = Number(number[1]);
  }
  return diagnostics
    .sort((left, right) => (left.severity === right.severity ? (left.file ?? "").localeCompare(right.file ?? "") || (left.line ?? 0) - (right.line ?? 0) : left.severity === "error" ? -1 : 1))
    .slice(0, MAX_DIAGNOSTICS);
}

function ensureOwnedBuildDirectory(root: string, outputDir: string, force: boolean): string {
  const out = resolveProjectPath(root, outputDir, { allowDirectory: true });
  if (out === root) throw new Error("the output directory cannot be the project root; choose a build subdirectory");
  if (existsSync(out)) {
    const stat = lstatSync(out);
    if (!stat.isDirectory()) throw new Error(`output path is not a directory: ${outputDir}`);
    if (!existsSync(join(out, BUILD_OWNER))) {
      if (!force) throw new Error(`refusing to write into ${outputDir}: it was not created by VicBot; choose a new --out or pass --force`);
      writeFileSync(join(out, BUILD_OWNER), `${JSON.stringify({ createdBy: "vic pro latex", version: 1 })}\n`, { mode: 0o600 });
    }
  } else {
    mkdirSync(out, { recursive: true, mode: 0o700 });
    writeFileSync(join(out, BUILD_OWNER), `${JSON.stringify({ createdBy: "vic pro latex", version: 1 })}\n`, { mode: 0o600 });
  }
  return out;
}

function diagnosticText(diagnostic: LatexDiagnostic): string {
  const where = diagnostic.file ? `${diagnostic.file}${diagnostic.line ? `:${diagnostic.line}` : ""}: ` : "";
  const source = diagnostic.source ? `\n    ${diagnostic.source}` : "";
  return `${diagnostic.severity}: ${where}${diagnostic.message}${source}`;
}

export async function compileLatex(project: string, options: LatexCompileOptions = {}): Promise<LatexCompileResult> {
  const started = Date.now();
  const root = resolveProjectRoot(project);
  const inspection = inspectLatexProject(root);
  const mainFile = requireMainFile(root, options.mainFile, inspection.documentCandidates);
  const which = options.which ?? ((command: string) => Bun.which(command));
  const compiler = resolveCompiler(options.compiler, which);
  const outputDir = options.outputDir ?? DEFAULT_OUTPUT;
  const out = ensureOwnedBuildDirectory(root, outputDir, options.force === true);
  const outputRel = relative(root, out).split(sep).join("/") || ".";
  const args = buildLatexInvocation(compiler.name, mainFile, outputRel);
  const base = basename(mainFile).replace(/\.tex$/i, "");
  const pdf = join(out, `${base}.pdf`);
  const log = join(out, `${base}.log`);
  const invocation: LatexInvocation = {
    command: compiler.path,
    args,
    cwd: root,
    env: latexEnvironment(),
    timeoutMs: Math.max(1_000, Math.min(600_000, options.timeoutMs ?? 120_000)),
  };
  let processResult: LatexProcessResult;
  try {
    processResult = await (options.runner ?? runLatexProcess)(invocation);
  } catch (error) {
    processResult = { exitCode: null, stdout: "", stderr: (error as Error).message, timedOut: false };
  }
  const logText = existsSync(log) ? (readBounded(log, 8 * 1024 * 1024) ?? "") : "";
  const diagnostics = logText ? parseLatexLog(logText, root, mainFile) : [];
  if (processResult.timedOut) {
    diagnostics.unshift({ severity: "error", message: "the compiler timed out and was stopped", file: null, line: null, source: null });
  } else if (processResult.exitCode !== 0 && !diagnostics.some((diagnostic) => diagnostic.severity === "error")) {
    const fallback = (processResult.stderr || processResult.stdout).trim().slice(-1200);
    diagnostics.unshift({ severity: "error", message: fallback || `the compiler exited with status ${processResult.exitCode ?? "unknown"}`, file: mainFile, line: null, source: null });
  }
  if (processResult.exitCode === 0 && !existsSync(pdf)) {
    diagnostics.unshift({ severity: "error", message: `the compiler finished without producing ${basename(pdf)}`, file: mainFile, line: null, source: null });
  }
  const artifacts = [pdf, log].filter((path) => existsSync(path));
  const warnings = [...inspection.warnings];
  if (processResult.exitCode === null) warnings.push("the compiler could not be started");
  return {
    ok: processResult.exitCode === 0 && !diagnostics.some((diagnostic) => diagnostic.severity === "error") && existsSync(pdf),
    compiler: compiler.name,
    compilerPath: compiler.path,
    args,
    cwd: root,
    mainFile,
    outputDir: out,
    pdfPath: existsSync(pdf) ? pdf : null,
    logPath: existsSync(log) ? log : null,
    exitCode: processResult.exitCode,
    timedOut: processResult.timedOut,
    durationMs: Date.now() - started,
    diagnostics,
    artifacts,
    warnings,
  };
}

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let at = 0;
  while (true) {
    const found = haystack.indexOf(needle, at);
    if (found < 0) return count;
    count += 1;
    at = found + needle.length;
  }
}

/** Preview or apply an exact edit in one project source file. */
export function editLatexFile(project: string, file: string, options: LatexEditOptions): LatexEditResult {
  if (!options.find) throw new Error("--find must not be empty");
  if (options.find.length > 20_000) throw new Error("--find is too long; keep an edit focused");
  const root = resolveProjectRoot(project);
  const absolute = resolveProjectPath(root, file, { mustExist: true });
  if (!EDIT_EXTENSIONS.has(absolute.slice(absolute.lastIndexOf(".")).toLowerCase())) {
    throw new Error(`refusing to edit ${file}: allowed extensions are ${[...EDIT_EXTENSIONS].join(", ")}`);
  }
  const before = readTextFile(absolute, 4 * 1024 * 1024);
  const replacements = countOccurrences(before, options.find);
  if (!replacements) throw new Error(`--find did not match anything in ${file}`);
  if (replacements > 1 && !options.all) throw new Error(`--find matches ${replacements} places in ${file}; add --all or use a more specific anchor`);
  const after = options.all ? before.split(options.find).join(options.replace) : before.replace(options.find, options.replace);
  const changed = before !== after;
  const relativePath = relative(root, absolute).split(sep).join("/");
  const diff = unifiedDiff(before, after, { context: 3, oldLabel: `a/${relativePath}`, newLabel: `b/${relativePath}` });
  let applied = false;
  if (options.apply && changed) {
    const current = readTextFile(absolute, 4 * 1024 * 1024);
    if (current !== before) throw new Error(`${file} changed while the edit was being prepared; preview it again`);
    replaceTextFile(absolute, after);
    applied = true;
  }
  return {
    file: relativePath,
    absolutePath: absolute,
    changed,
    replacements: options.all ? replacements : 1,
    beforeHash: hash(before),
    afterHash: hash(after),
    diff,
    applied,
  };
}

function compileText(result: LatexCompileResult): string {
  const lines = [
    `LaTeX ${result.ok ? "compiled" : "did not compile"} with ${result.compiler} (exit ${result.exitCode ?? "unknown"}${result.timedOut ? ", timed out" : ""}).`,
    `project: ${result.cwd}`,
    `main: ${result.mainFile}`,
    `output: ${result.outputDir}`,
    `pdf: ${result.pdfPath ?? "none"}`,
    `command: ${[result.compiler, ...result.args].join(" ")}`,
    "shell escape: disabled (-no-shell-escape; openin_any=p, openout_any=p)",
  ];
  for (const warning of result.warnings) lines.push(`warning: ${warning}`);
  if (result.diagnostics.length) {
    lines.push("", "Diagnostics:");
    for (const diagnostic of result.diagnostics) lines.push(diagnosticText(diagnostic));
  } else {
    lines.push("", "Diagnostics: none");
  }
  return lines.join("\n");
}

export async function runLatexAction(actionId: string, args: string[], options: ProfessionalRunOptions = {}): Promise<ProfessionalResult> {
  const cwd = options.cwd ?? process.cwd();
  if (actionId === "inspect") {
    const parsed = parseArgs(args);
    allowOnly(parsed, ["main"]);
    if (parsed.rest.length > 1) throw new Error("usage: vic pro latex inspect <project>");
    const project = parsed.rest[0] ?? cwd;
    const inspection = inspectLatexProject(project);
    const main = textFlag(parsed, "main") ?? inspection.mainFile;
    const lines = [
      `LaTeX project: ${inspection.root}`,
      `main: ${main ?? "not selected"}`,
      `files: ${inspection.files.length}`,
      ...inspection.documentCandidates.map((candidate) => `candidate: ${candidate}`),
      ...inspection.files.map((file) => `  ${file.path} (${file.bytes} bytes, ${file.lines} lines)`),
      ...inspection.warnings.map((warning) => `warning: ${warning}`),
    ];
    return {
      plugin: "latex",
      action: actionId,
      ok: !!main,
      text: lines.join("\n"),
      data: { ...inspection, selectedMain: main },
      artifacts: [],
      warnings: inspection.warnings,
      checks: [{ id: "main-file", ok: !!main, detail: main ? `selected ${main}` : "no unambiguous main document" }],
    };
  }
  if (actionId === "compile") {
    const parsed = parseArgs(args);
    allowOnly(parsed, ["main", "out", "compiler", "timeout", "force"]);
    if (parsed.rest.length > 1) throw new Error("usage: vic pro latex compile <project> [--main file] [--out dir]");
    const project = parsed.rest[0] ?? cwd;
    const compiler = textFlag(parsed, "compiler") as LatexCompiler | undefined;
    if (compiler && !(LATEX_COMPILERS as readonly string[]).includes(compiler)) throw new Error(`--compiler must be one of ${LATEX_COMPILERS.join(", ")}`);
    const result = await compileLatex(project, {
      mainFile: textFlag(parsed, "main"),
      outputDir: textFlag(parsed, "out"),
      compiler,
      force: parsed.set.has("force"),
      timeoutMs: numberFlag(parsed, "timeout", 120_000, 1_000, 600_000),
    });
    return {
      plugin: "latex",
      action: actionId,
      ok: result.ok,
      text: compileText(result),
      data: result,
      artifacts: result.artifacts,
      warnings: result.warnings,
      checks: [
        { id: "compile", ok: result.ok, detail: result.ok ? `${result.compiler} produced ${result.pdfPath}` : `${result.diagnostics.filter((diagnostic) => diagnostic.severity === "error").length} error(s)` },
        { id: "shell-escape", ok: true, detail: "disabled by -no-shell-escape and paranoid Web2C input/output rules" },
        { id: "project-paths", ok: true, detail: `main file and build directory are inside ${result.cwd}` },
      ],
    };
  }
  if (actionId === "edit") {
    const parsed = parseArgs(args);
    allowOnly(parsed, ["find", "replace", "all", "apply"]);
    if (parsed.rest.length !== 2) throw new Error("usage: vic pro latex edit <project> <file> --find <text> --replace <text> [--all] [--apply]");
    const find = requiredTextFlag(parsed, "find");
    if (!parsed.values.has("replace")) throw new Error("--replace is required (use --replace= to delete the matched text)");
    const replace = parsed.values.get("replace")!;
    const result = editLatexFile(parsed.rest[0]!, parsed.rest[1]!, {
      find,
      replace,
      all: parsed.set.has("all"),
      apply: parsed.set.has("apply"),
    });
    const text = [
      `${result.changed ? "Edit preview" : "No change"} for ${result.file}: ${result.replacements} replacement(s)`,
      result.diff,
      result.applied ? `\nWritten to ${result.absolutePath}` : "\nPreview only; pass --apply to write this edit.",
    ].join("\n");
    return {
      plugin: "latex",
      action: actionId,
      ok: true,
      text,
      data: result,
      artifacts: result.applied ? [result.absolutePath] : [],
      warnings: [],
      checks: [
        { id: "unique-match", ok: result.replacements === 1 || parsed.set.has("all"), detail: `${result.replacements} exact match(es)` },
        { id: "write", ok: !result.applied || result.changed, detail: result.applied ? "written atomically" : "preview only" },
      ],
    };
  }
  throw new Error(`latex has no action "${actionId}"`);
}
