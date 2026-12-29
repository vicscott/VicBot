import { setProfessionalPluginInstalled } from "./install";
import { professionalPlugin, professionalPlugins, runProfessionalAction } from "./registry";
import { isProfessionalPluginId } from "./types";

/**
 * `vic pro …` — the opt-in local professional tools.
 *
 * The persona-facing plugin catalogue is deliberately not touched here. These commands can compile
 * a project, edit one named source file or write a new plan/calendar, so they are person-invoked and
 * never part of an automatic read path.
 */

const HELP = `vic pro — opt-in local tools for LaTeX, conference schedules and documents

  vic pro list [--json]              installed state and actions; writes nothing
  vic pro enable <id>                opt in to latex, conference or documents
  vic pro disable <id>               remove only the install marker; keeps projects, plans and calendars

  vic pro latex inspect <project> [--main file] [--json]
                                     list .tex files and identify the main document
  vic pro latex compile <project> [--main file] [--out build/vicbot]
                                     [--compiler latexmk|pdflatex|xelatex|lualatex]
                                     [--timeout 120000] [--force] [--json]
                                     compile without a shell, with shell escape disabled; diagnostics
                                     come from the .log and name the source line where possible
  vic pro latex edit <project> <file> --find <text> --replace <text>
                                     [--all] [--apply] [--json]
                                     show a unified diff; write only with --apply, and only inside
                                     the canonical project root

  vic pro conference schedule <schedule.json> [--preferences prefs.json]
                                     [--out plan.json] [--json]
                                     choose talks by preference, check overlaps and walking time,
                                     and model partial attendance with availability windows
  vic pro conference export <plan.json> --out <calendar.ics> [--json]
                                     write an iCalendar file; an existing file is never replaced

  vic pro documents citations <document.tex> [--bib references.bib] [--strict] [--json]
                                     check cited keys, unused entries and required BibTeX fields
  vic pro documents compare <old> <new> [--context n] [--json]
                                     line-by-line version comparison and citation changes; read-only

All commands are opt-in per plugin. A path is always explicit; no command walks a home directory or
writes a file unless the command above names that write. Generated and edited content never uses a
shell.

Conference input is JSON. A talk has id, title, day (YYYY-MM-DD), start/end (HH:MM), room and optional
building, track, speakers, url, priority. Preferences can be embedded under "preferences" or supplied
with --preferences:
  interests, mustSee, avoid, avoidTracks, days,
  availability: [{day, start, end}], allowPartial, maxTalksPerDay, minGapMinutes,
  walking: {defaultMinutes, sameRoomMinutes, sameBuildingMinutes, minutes: {"Room A->Room B": 12}},
  origin: {room, building, at}
A 09:20 talk in another room with a 10-minute walk shows "leave 09:10". Partial attendance appears in
the plan and narrows the calendar event to the attended window.`;

function idOf(raw: string | undefined): "latex" | "conference" | "documents" {
  if (!raw || !isProfessionalPluginId(raw)) throw new Error("choose a plugin id: latex, conference or documents");
  return raw;
}

function printPlugin(id: string): void {
  const plugin = professionalPlugin(id);
  if (!plugin) throw new Error(`unknown professional plugin: ${id}`);
  const state = plugin.status();
  console.log(`${plugin.name} (${plugin.id}) — ${state.installed ? "installed" : "not installed"}, ${state.configured ? "configured" : "not configured"}, ${state.connected ? "connected" : "not connected"}`);
  console.log(`  ${plugin.summary}`);
  for (const action of plugin.actions) console.log(`  ${action.readOnly ? "read" : "person-only"}: ${action.usage}`);
  if (state.missing.length) console.log(`  missing: ${state.missing.join("; ")}`);
}

export async function professionalCommand(argv: string[]): Promise<void> {
  const [command = "help", ...tail] = argv;
  if (!command || command === "help" || command === "--help" || command === "-h") {
    console.log(HELP);
    return;
  }
  const json = tail.includes("--json") || argv.includes("--json");
  const rest = tail.filter((arg) => arg !== "--json");
  try {
    if (command === "list" || command === "ls") {
      const views = professionalPlugins();
      if (json) {
        console.log(JSON.stringify(views, null, 2));
        return;
      }
      for (const plugin of views) {
        const state = plugin.status;
        console.log(`${plugin.id}  ${state.installed ? "installed" : "not installed"}${state.configured ? "" : ", not configured"}${state.connected ? "" : ", not connected"}`);
        console.log(`    ${plugin.summary}`);
        if (state.missing.length) console.log(`    missing: ${state.missing.join("; ")}`);
      }
      return;
    }
    if (command === "enable" || command === "install") {
      const id = idOf(rest[0]);
      setProfessionalPluginInstalled(id, true);
      if (json) console.log(JSON.stringify({ plugin: id, installed: true }, null, 2));
      else console.log(`Enabled ${id}. Its commands are now available.`);
      return;
    }
    if (command === "disable" || command === "remove") {
      const id = idOf(rest[0]);
      setProfessionalPluginInstalled(id, false);
      if (json) console.log(JSON.stringify({ plugin: id, installed: false }, null, 2));
      else console.log(`Disabled ${id}. The marker was removed; projects, plans and exported calendars are untouched.`);
      return;
    }
    if (!isProfessionalPluginId(command)) throw new Error(`unknown professional command: ${command}. Run \`vic pro help\`.`);
    const action = rest[0];
    if (!action) {
      printPlugin(command);
      return;
    }
    const result = await runProfessionalAction(command, action, rest.slice(1), { cwd: process.cwd() });
    if (json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(result.text);
      for (const warning of result.warnings) console.log(`warning: ${warning}`);
    }
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
