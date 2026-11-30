/**
 * The templates shipped with the program. They are text imports, so `bun build --compile` embeds
 * them; a compiled executable has no checkout `templates/` directory to read.
 */
import build from "../templates/build.md" with { type: "text" };
import chair from "../templates/chair.md" with { type: "text" };
import explore from "../templates/explore.md" with { type: "text" };
import operate from "../templates/operate.md" with { type: "text" };
import protocol from "../templates/protocol.md" with { type: "text" };
import tune from "../templates/tune.md" with { type: "text" };
import verify from "../templates/verify.md" with { type: "text" };

export const TEMPLATE_TEXT: Readonly<Record<string, string>> = {
  build,
  chair,
  explore,
  operate,
  protocol,
  tune,
  verify,
};
