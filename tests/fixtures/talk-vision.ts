// Preloaded only in the isolated daemon test. Script the two model boundaries,
// leaving HTTP, persistence, queuing, image grouping and the worker loop intact.
import { mock } from "bun:test";
import { FixtureSemanticProvider } from "../../src/semantics/fixture-provider";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
const trace = (line: string) => appendFileSync(join(process.env.VICBOT_HOME!, "models.log"), line + "\n");
let decisions = 0,
  vision = 0;
const run = FixtureSemanticProvider.prototype.run;
FixtureSemanticProvider.prototype.run = async function (call) {
  if (call.request.operation !== "understand") return run.call(this, call);
  trace("understand");
  if (++decisions === 2) throw Error("fixture decision unavailable");
  const result = await run.call(this, call);
  if (decisions >= 3)
    result.output = {
      ...(result.output as object),
      relation: "followup",
      intents: [{ kind: "question", confidence: 1 }],
      conversationRequest: { action: "recognize-images", target: "p1" },
    };
  return result;
};
mock.module("../../src/engine/model-call", () => ({
  runToolFreeModel: async (call: { purpose: string; images: unknown[] }) => {
    if (call.purpose !== "vision" || call.images.length !== 1) throw Error("unexpected model request");
    trace("vision");
    return ++vision === 1
      ? { ok: false, text: null }
      : { ok: true, text: JSON.stringify([{ image: 1, text: "recognized fixture", visual: "" }]) };
  },
}));
