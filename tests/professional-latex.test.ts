import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildLatexInvocation,
  compileLatex,
  editLatexFile,
  inspectLatexProject,
  parseLatexLog,
  resolveProjectPath,
  resolveProjectRoot,
  type LatexRunner,
} from "../src/professional/latex";
import { setProfessionalPluginInstalled } from "../src/professional/install";
import { professionalPlugins, runProfessionalAction } from "../src/professional/registry";

const dirs: string[] = [];

function project(files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vicbot-latex-")));
  dirs.push(root);
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, content);
  }
  return root;
}

function which(command: string): string | null {
  return command === "pdflatex" ? "/usr/bin/pdflatex" : null;
}

function fakeRunner(exitCode: number, log: string, pdf = true): LatexRunner {
  return async (invocation) => {
    const output = invocation.args.find((arg) => arg.startsWith("-output-directory=") || arg.startsWith("-outdir="))!.split("=")[1]!;
    const dir = join(invocation.cwd, output);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "main.log"), log);
    if (pdf) writeFileSync(join(dir, "main.pdf"), "%PDF-1.4\n");
    return { exitCode, stdout: "", stderr: "", timedOut: false };
  };
}

beforeEach(() => {
  setProfessionalPluginInstalled("latex", false);
});

afterEach(() => {
  setProfessionalPluginInstalled("latex", false);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("project paths stay inside the canonical root and refuse symlinks", () => {
  const root = project({ "main.tex": "\\documentclass{article}" });
  expect(resolveProjectRoot(root)).toBe(root);
  expect(resolveProjectPath(root, "chapters/intro.tex")).toBe(join(root, "chapters/intro.tex"));
  expect(() => resolveProjectPath(root, "../outside.tex")).toThrow("leaves the project");
  expect(() => resolveProjectPath(root, "/etc/passwd")).toThrow("absolute path");
  const outside = mkdtempSync(join(tmpdir(), "vicbot-outside-"));
  dirs.push(outside);
  symlinkSync(outside, join(root, "linked"));
  expect(() => resolveProjectPath(root, "linked/main.tex")).toThrow("symbolic link");
});

test("inspect finds the main document and warns about shell-escape constructs", () => {
  const root = project({
    "main.tex": "\\documentclass{article}\n\\begin{document}hi\\end{document}\n",
    "chapter.tex": "\\section{One}\n",
    "notes/old.tex": "\\documentclass{book}\n",
    "escape.tex": "\\write18{echo bad}\n",
  });
  const inspection = inspectLatexProject(root);
  expect(inspection.mainFile).toBe("main.tex");
  expect(inspection.documentCandidates.sort()).toEqual(["main.tex", "notes/old.tex"]);
  expect(inspection.files.map((file) => file.path)).toContain("chapter.tex");
  expect(inspection.warnings.join("\n")).toContain("-no-shell-escape");
});

test("compiler arguments disable shell escape and keep the output directory inside the project", () => {
  const args = buildLatexInvocation("pdflatex", "main.tex", "build/vicbot");
  expect(args).toContain("-no-shell-escape");
  expect(args).not.toContain("-shell-escape");
  expect(args).toContain("-output-directory=build/vicbot");
  expect(args.at(-1)).toBe("main.tex");
  const latexmk = buildLatexInvocation("latexmk", "main.tex", "build/vicbot");
  expect(latexmk).toContain("-no-shell-escape");
  expect(latexmk).toContain("-outdir=build/vicbot");
});

test("compile returns the PDF, arguments and parsed diagnostics", async () => {
  const root = project({ "main.tex": "\\documentclass{article}\n\\begin{document}\ntext\n\\end{document}\n" });
  const result = await compileLatex(root, {
    compiler: "pdflatex",
    which,
    runner: fakeRunner(0, "LaTeX Warning: Reference `missing' undefined on input line 7.\n"),
  });
  expect(result.ok).toBe(true);
  expect(result.compiler).toBe("pdflatex");
  expect(result.pdfPath).not.toBeNull();
  expect(result.args).toContain("-no-shell-escape");
  expect(result.diagnostics.some((diagnostic) => diagnostic.severity === "warning" && diagnostic.line === 7)).toBe(true);
  expect(result.artifacts).toContain(result.pdfPath!);
});

test("compile reports a source line for a log error", async () => {
  const root = project({ "main.tex": "\\documentclass{article}\n\\begin{document}\n\\badcommand\n\\end{document}\n" });
  const result = await compileLatex(root, {
    compiler: "pdflatex",
    which,
    runner: fakeRunner(1, "! Undefined control sequence.\nl.3 \\badcommand\n", false),
  });
  expect(result.ok).toBe(false);
  expect(result.diagnostics.some((diagnostic) => diagnostic.severity === "error" && diagnostic.line === 3)).toBe(true);
});

test("parseLatexLog handles file:line errors, package warnings and overfull boxes", () => {
  const root = project({ "main.tex": "one\ntwo\nthree\n" });
  const diagnostics = parseLatexLog(
    ["main.tex:2: Something broke", "Package hyperref Warning: Token not allowed on input line 3.", "Overfull \\hbox (2.0pt too wide) in paragraph at lines 1--2"].join("\n"),
    root,
    "main.tex",
  );
  expect(diagnostics.some((diagnostic) => diagnostic.severity === "error" && diagnostic.line === 2 && diagnostic.source === "two")).toBe(true);
  expect(diagnostics.some((diagnostic) => diagnostic.severity === "warning" && diagnostic.line === 3)).toBe(true);
  expect(diagnostics.some((diagnostic) => diagnostic.severity === "warning" && /Overfull/.test(diagnostic.message))).toBe(true);
});

test("compile refuses an existing build directory it does not own", async () => {
  const root = project({ "main.tex": "\\documentclass{article}\n" });
  mkdirSync(join(root, "build", "vicbot"), { recursive: true });
  writeFileSync(join(root, "build", "vicbot", "notes.txt"), "mine");
  await expect(compileLatex(root, { compiler: "pdflatex", which, runner: fakeRunner(0, "") })).rejects.toThrow("not created by VicBot");
});

test("edit previews by default, refuses ambiguous anchors and writes only on apply", () => {
  const root = project({ "main.tex": "Hello world\nHello world\n" });
  expect(() => editLatexFile(root, "main.tex", { find: "Hello", replace: "Hi" })).toThrow("matches 2 places");
  const preview = editLatexFile(root, "main.tex", { find: "Hello world\nHello", replace: "Hi world\nHello" });
  expect(preview.changed).toBe(true);
  expect(preview.applied).toBe(false);
  expect(readFileSync(join(root, "main.tex"), "utf8")).toContain("Hello world");
  const applied = editLatexFile(root, "main.tex", { find: "Hello world\nHello", replace: "Hi world\nHello", apply: true });
  expect(applied.applied).toBe(true);
  expect(readFileSync(join(root, "main.tex"), "utf8")).toStartWith("Hi world");
  const all = editLatexFile(root, "main.tex", { find: "world", replace: "there", all: true });
  expect(all.replacements).toBe(2);
  const removed = editLatexFile(root, "main.tex", { find: "Hello world\n", replace: "Hello\n", apply: true });
  expect(removed.applied).toBe(true);
  expect(readFileSync(join(root, "main.tex"), "utf8")).toContain("Hello\n");
});

test("an empty replacement deletes exact text when applied", () => {
  const root = project({ "main.tex": "remove me\nkeep\n" });
  const result = editLatexFile(root, "main.tex", { find: "remove ", replace: "", apply: true });
  expect(result.applied).toBe(true);
  expect(readFileSync(join(root, "main.tex"), "utf8")).toBe("me\nkeep\n");
});

test("professional tools are opt-in and the registry refuses before enable", async () => {
  const root = project({ "main.tex": "\\documentclass{article}\n\\begin{document}x\\end{document}\n" });
  const blocked = await runProfessionalAction("latex", "inspect", [root]);
  expect(blocked.ok).toBe(false);
  expect(blocked.text).toContain("not installed");
  setProfessionalPluginInstalled("latex", true);
  const allowed = await runProfessionalAction("latex", "inspect", [root]);
  expect(allowed.ok).toBe(true);
  expect(allowed.data).toMatchObject({ selectedMain: "main.tex" });
  expect(professionalPlugins().map((plugin) => plugin.id).sort()).toEqual(["conference", "documents", "latex"]);
});
