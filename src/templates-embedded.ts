/**
 * The templates shipped with the program. They are text imports, so `bun build --compile` embeds
 * them; a compiled executable has no checkout `templates/` directory to read.
 */
import build from "../templates/build.md" with { type: "text" };
import chair from "../templates/chair.md" with { type: "text" };
import chat from "../templates/chat.md" with { type: "text" };
import explore from "../templates/explore.md" with { type: "text" };
import operate from "../templates/operate.md" with { type: "text" };
import plan from "../templates/plan.md" with { type: "text" };
import protocol from "../templates/protocol.md" with { type: "text" };
import triage from "../templates/triage.md" with { type: "text" };
import tune from "../templates/tune.md" with { type: "text" };
import verify from "../templates/verify.md" with { type: "text" };

export const TEMPLATE_TEXT: Readonly<Record<string, string>> = {
  build,
  chair,
  chat,
  explore,
  operate,
  plan,
  protocol,
  triage,
  tune,
  verify,
};
