import { createHash } from "node:crypto";
import { activePacks } from "./market";
import { enabledSkills, managePi, piCatalog, readSkill } from "./pi-catalog";
import { piWebEntry } from "./pi-ecosystem";
import { PROFESSIONAL_PLUGIN_IDS, isProfessionalPluginId } from "./professional/types";
import { professionalPluginInstalled, setProfessionalPluginInstalled } from "./professional/install";
import type { Task } from "./types";

/** Provider-owned installations remain authoritative. Never load entry code to list them. */
export function localExtensions() {
  return {
    ...piCatalog(),
    webSearch: !!piWebEntry(),
    professional: PROFESSIONAL_PLUGIN_IDS.map((id) => ({ id, enabled: professionalPluginInstalled(id) })),
  };
}
export async function manageExtension(input: Record<string, unknown>, device: string) {
  if (device !== "local") throw Error("Local host required");
  if (input.op !== "professional") return managePi(input, device);
  const { id, enabled } = input;
  if (typeof id !== "string" || !isProfessionalPluginId(id) || typeof enabled !== "boolean")
    throw Error("Invalid professional plugin");
  setProfessionalPluginInstalled(id, enabled);
  return { id, enabled: professionalPluginInstalled(id) };
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
/** The same read contract for selected VicBot skills and owner-approved Pi guides. */
export function taskSkills(task: Task, personal: boolean) {
  const guides = activePacks(task).flatMap(({ install, skills }) =>
    skills.map((skill) => {
      const id = "v" + digest(JSON.stringify([install.pack.id, skill.id])).slice(0, 20);
      const text = JSON.stringify({
        pack: install.pack.name,
        version: install.pack.version,
        ...skill,
        cautions: install.pack.cautions,
      });
      return { id, tool: skill.name, description: skill.when, sha256: digest(text), text };
    }),
  );
  return [
    ...guides,
    ...(personal ? enabledSkills().map(({ id, tool, description, sha256 }) => ({ id, tool, description, sha256, text: null })) : []),
  ];
}
export function readTaskSkill(task: Task, personal: boolean, selected: ReturnType<typeof taskSkills>[number]) {
  const live = taskSkills(task, personal).find((s) => s.id === selected.id && s.sha256 === selected.sha256);
  if (!live) throw Error("Skill changed or no longer enabled");
  return live.text ?? readSkill(live.id, live.sha256);
}
