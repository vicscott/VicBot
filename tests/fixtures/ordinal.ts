// Keep accepted articles queued so the real loopback daemon never fetches a URL.
import { mock } from "bun:test";
import * as worker from "../../src/wake/worker";
import { FixtureSemanticProvider } from "../../src/semantics/fixture-provider";
const original = { ...worker };
mock.module("../../src/wake/worker", () => ({ ...original, startWorker: () => {} }));
const run = FixtureSemanticProvider.prototype.run;
FixtureSemanticProvider.prototype.run = async function (call) {
  const result = await run.call(this, call);
  if (call.request.operation === "understand") {
    const id = process.env.ORDINAL_TARGET;
    const candidate = call.request.candidates?.find((c) => c.id === id);
    if (!candidate?.title?.includes("forward order 2 of 3")) throw Error("second reading not offered after restart");
    result.output = {
      ...(result.output as object),
      relation: "followup",
      references: [{ text: "第二篇", targetId: id }],
      intents: [{ kind: "question", confidence: 1 }],
    };
  }
  return result;
};
