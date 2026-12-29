import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOME } from "../config";
import { isProfessionalPluginId, type ProfessionalPluginId } from "./types";

/**
 * Installation markers for the professional plugins.
 *
 * Like the connector and domain-pack plugins, nothing here is created by import. A person opts in
 * with `vic pro enable <id>`; the marker is an ordinary local file under `$VICBOT_HOME/professional`.
 * Removing a plugin only removes the marker. It never deletes a project, a plan or an exported
 * calendar, because those are the person's files rather than plugin state.
 */

const root = (): string => process.env.VICBOT_PRO_DIR?.trim() || join(HOME, "professional");

export function professionalPluginDir(id: ProfessionalPluginId): string {
  return join(root(), id);
}

export function professionalPluginInstalled(id: ProfessionalPluginId): boolean {
  return existsSync(join(professionalPluginDir(id), "installed"));
}

export function setProfessionalPluginInstalled(id: string, installed: boolean): void {
  if (!isProfessionalPluginId(id)) throw new Error(`unknown professional plugin: ${id}`);
  const dir = professionalPluginDir(id);
  if (!installed) {
    rmSync(join(dir, "installed"), { force: true });
    return;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "installed"), "", { mode: 0o600 });
}
