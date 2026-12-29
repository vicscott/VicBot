/**
 * First-party harness manifests as bundled text. The scanner still validates them through the same
 * parser as files and user plugins; only the source differs in a compiled executable.
 *
 * Codex and DeepSeek Harness are deliberately absent: they are optional stdio plugins under
 * `plugins/agents/`, installed into the user's harness directory. Pi remains the one built-in
 * runtime, so removing every optional plugin still leaves every role and route served.
 */
import localChat from '../../harness/local-chat.json' with { type: 'text' };
import nullManifest from "../../harness/null.json" with { type: "text" };
import openaiCompatible from "../../harness/openai-compatible.json" with { type: "text" };
import pi from "../../harness/pi.json" with { type: "text" };

export const BUILTIN_MANIFESTS: ReadonlyArray<{ name: string; text: string }> = [
  { name: "local-chat.json", text: localChat as unknown as string },
  { name: "null.json", text: nullManifest as unknown as string },
  { name: "openai-compatible.json", text: openaiCompatible as unknown as string },
  { name: "pi.json", text: pi as unknown as string },
];
