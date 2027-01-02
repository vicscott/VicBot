import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.VICBOT_HOME = mkdtempSync(join(tmpdir(), "vicbot-test-"));
process.env.VICBOT_HOST ??= "127.0.0.1";
process.env.VICBOT_HARNESSES = "null";
process.env.VICBOT_NULL_DELAY_MS = "5";
process.env.VICBOT_CONCURRENCY = "4";
// A daemon spawned by an integration test is a separate process; it opts in to the fixture provider.
process.env.VICBOT_SEMANTIC_FIXTURE = "1";

// Imported after the environment above: an ESM import is evaluated before this file's top-level
// assignments, and config.ts captures VICBOT_HOME at import time.
const { setSemanticServiceForTest } = await import("../src/semantics");
const { semanticTestService } = await import("./semantic-stub");
// Existing channel tests exercise transport and records; this deterministic provider keeps their
// route shape while production uses the real Pi provider.
setSemanticServiceForTest(semanticTestService());
