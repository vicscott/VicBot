export * from "./types";
export * from "./research";
export { validateSemanticOutput, validateSemanticRequest, validCandidateId } from "./validate";
export { SemanticService } from "./service";
export { PiSemanticProvider } from "./pi-provider";

import { FixtureSemanticProvider } from "./fixture-provider";
import { PiSemanticProvider } from "./pi-provider";
import { SemanticService } from "./service";

let shared: SemanticService | null = null;
let testOverride = false;

/**
 * The production service. It has one provider by default and no local fallback: if the real Pi
 * runtime is absent, over budget or cancelled, every caller receives an explicit failure.
 */
export function semanticService(): SemanticService {
  // A child-process integration test cannot inject a service through the module graph; it opts in
  // to the deterministic fixture with an environment variable. Production never sets it.
  return shared ??= new SemanticService({
    provider: process.env.VICBOT_SEMANTIC_FIXTURE === "1" ? new FixtureSemanticProvider() : new PiSemanticProvider(),
  });
}

/** Tests and a deliberate provider swap. Production code never calls this. */
export function setSemanticServiceForTest(service: SemanticService | null): void {
  shared = service;
  testOverride = service !== null;
}

/** True only when a test injected a mock semantic service or enabled the deterministic fixture. */
export function hasTestSemanticOverride(): boolean {
  return testOverride || process.env.VICBOT_SEMANTIC_FIXTURE === "1";
}
