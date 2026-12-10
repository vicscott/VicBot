import { readFileSync } from "node:fs";
import { parsePluginManifest, parsePluginModelRequest, parsePluginOutput, parsePluginRequest, pluginRecord } from "../src/capabilities/protocol";
import { MAX_PACK_BYTES, parsePack } from "../src/market";

function readJson(path: string, limit: number): unknown {
  const raw = readFileSync(path);
  if (raw.byteLength > limit) throw new Error(`JSON exceeds ${limit} bytes`);
  return JSON.parse(raw.toString("utf8"));
}

try {
  const [path, fixture] = process.argv.slice(2);
  if (!path || process.argv.length > 4) throw new Error("usage: bun run plugin:check <pack-or-manifest.json> [fixture.json]");
  const document = readJson(path, MAX_PACK_BYTES);
  if ((document as { format?: unknown } | null)?.format === "vicbot.pack/1") {
    if (fixture) throw new Error("a domain pack does not take an invocation fixture");
    const pack = parsePack(document);
    console.log(`Validated domain pack ${pack.id} ${pack.version}`);
  } else {
    const manifest = parsePluginManifest(document);
    if (fixture) {
      const sample = pluginRecord(readJson(fixture, 1024 * 1024), ["request", "output", "modelRequest"], "fixture");
      const request = parsePluginRequest(sample.request, manifest);
      parsePluginOutput(sample.output, request);
      if (sample.modelRequest !== undefined) parsePluginModelRequest(sample.modelRequest, request);
    }
    console.log(`Validated ${manifest.protocol} ${manifest.id} ${manifest.version}${fixture ? " and its invocation fixture" : ""}`);
  }
} catch (error) {
  console.error(error instanceof SyntaxError ? "Invalid JSON" : (error as Error).message);
  process.exitCode = 1;
}
