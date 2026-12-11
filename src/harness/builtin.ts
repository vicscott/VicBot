/**
 * First-party harness manifests as bundled text. The scanner still validates them through the same
 * parser as files and user plugins; only the source differs in a compiled executable.
 */
import codex from "../../harness/codex.json" with { type: "text" };
import deepseek from "../../harness/deepseek.json" with { type: "text" };
import nullManifest from "../../harness/null.json" with { type: "text" };
import pi from "../../harness/pi.json" with { type: "text" };

export const BUILTIN_MANIFESTS: ReadonlyArray<{ name: string; text: string }> = [
  { name: "codex.json", text: codex as unknown as string },
  { name: "deepseek.json", text: deepseek as unknown as string },
  { name: "null.json", text: nullManifest as unknown as string },
  { name: "pi.json", text: pi as unknown as string },
];
