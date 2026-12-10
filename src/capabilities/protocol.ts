export const PLUGIN_PROTOCOL = "vicbot.capability/1";

const PERMISSIONS = ["source.read", "library.propose", "memory.propose", "model.generate"] as const;
export type PluginPermission = typeof PERMISSIONS[number];

export interface PluginManifest {
  protocol: typeof PLUGIN_PROTOCOL;
  id: string;
  version: string;
  name: string;
  description: string;
  permissions: PluginPermission[];
}

export interface PluginRequest {
  protocol: typeof PLUGIN_PROTOCOL;
  invocationId: string;
  plugin: { id: string; version: string };
  input: { text: string; language?: string };
  grants: PluginPermission[];
  sources: { id: string; title: string; text: string }[];
}

export interface PluginOutput {
  protocol: typeof PLUGIN_PROTOCOL;
  invocationId: string;
  result: { text: string; sourceIds: string[] };
  memory?: { text: string; subject: string; area: "research" | "life" | "general"; sourceId: string }[];
  library?: { title: string; sourceId: string }[];
}

export interface PluginModelRequest {
  protocol: typeof PLUGIN_PROTOCOL;
  invocationId: string;
  callId: string;
  operation: "model.generate";
  prompt: string;
  sourceIds: string[];
}

export function pluginRecord(value: unknown, fields: string[], label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be a JSON object`);
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !fields.includes(key))) throw new Error(`${label} has an unsupported field`);
  return record;
}

function text(value: unknown, limit: number, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > limit || value.includes("\0")) {
    throw new Error(`${label} must contain 1–${limit} characters`);
  }
  return value.trim();
}

function items(value: unknown, limit: number, label: string): unknown[] {
  if (!Array.isArray(value) || value.length > limit) throw new Error(`${label} must be an array of at most ${limit} items`);
  return value;
}

function permissions(value: unknown): PluginPermission[] {
  const list = items(value, PERMISSIONS.length, "permissions");
  if (list.some((item) => !PERMISSIONS.includes(item as PluginPermission)) || new Set(list).size !== list.length) {
    throw new Error("permissions must be supported and unique");
  }
  return list as PluginPermission[];
}

export function parsePluginManifest(value: unknown): PluginManifest {
  const info = pluginRecord(value, ["protocol", "id", "version", "name", "description", "permissions"], "manifest");
  if (info.protocol !== PLUGIN_PROTOCOL) throw new Error(`expected ${PLUGIN_PROTOCOL}`);
  const id = text(info.id, 100, "id");
  if (!/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*){1,4}$/.test(id)) throw new Error("id must be publisher-scoped, e.g. lab.paper-notes");
  const version = text(info.version, 40, "version");
  if (!/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version)) throw new Error("version must be major.minor.patch");
  return {
    protocol: PLUGIN_PROTOCOL, id, version, name: text(info.name, 80, "name"),
    description: text(info.description, 400, "description"), permissions: permissions(info.permissions),
  };
}

export function parsePluginRequest(value: unknown, manifest: PluginManifest): PluginRequest {
  const request = pluginRecord(value, ["protocol", "invocationId", "plugin", "input", "grants", "sources"], "invocation");
  const plugin = pluginRecord(request.plugin, ["id", "version"], "plugin");
  if (request.protocol !== PLUGIN_PROTOCOL || plugin.id !== manifest.id || plugin.version !== manifest.version) {
    throw new Error("invocation does not match the manifest");
  }
  const input = pluginRecord(request.input, ["text", "language"], "input");
  const grants = permissions(request.grants);
  if (grants.some((grant) => !manifest.permissions.includes(grant))) throw new Error("grant is missing from the manifest");
  const sources = items(request.sources, 16, "sources").map((value) => {
    const source = pluginRecord(value, ["id", "title", "text"], "source");
    return { id: text(source.id, 120, "source id"), title: text(source.title, 300, "source title"), text: text(source.text, 8000, "source text") };
  });
  if (sources.length && !grants.includes("source.read")) throw new Error("source.read grant is required");
  const sourceIds = new Set(sources.map((source) => source.id));
  if (sourceIds.size !== sources.length) throw new Error("source ids must be unique");
  return {
    protocol: PLUGIN_PROTOCOL, invocationId: text(request.invocationId, 120, "invocation id"),
    plugin: { id: manifest.id, version: manifest.version }, grants, sources,
    input: { text: text(input.text, 16000, "input text"), ...(input.language === undefined ? {} : { language: text(input.language, 35, "input language") }) },
  };
}

export function parsePluginOutput(value: unknown, request: PluginRequest): PluginOutput {
  const response = pluginRecord(value, ["protocol", "invocationId", "result", "memory", "library"], "output");
  if (response.protocol !== PLUGIN_PROTOCOL || response.invocationId !== request.invocationId) {
    throw new Error("output does not match this invocation");
  }
  const available = new Set(request.sources.map((source) => source.id));
  const sourceId = (value: unknown) => {
    if (typeof value !== "string" || !available.has(value)) throw new Error("output referred to an unavailable source");
    return value;
  };
  const result = pluginRecord(response.result, ["text", "sourceIds"], "result");
  const proposed = (field: "memory" | "library") => {
    if (response[field] === undefined) return [];
    if (!request.grants.includes(`${field}.propose`)) throw new Error(`${field}.propose grant is required`);
    return items(response[field], 10, field);
  };
  const memory = proposed("memory").map((value) => {
    const entry = pluginRecord(value, ["text", "subject", "area", "sourceId"], "memory proposal");
    if (entry.area !== "research" && entry.area !== "life" && entry.area !== "general") throw new Error("unsupported memory area");
    return { text: text(entry.text, 2000, "memory text"), subject: text(entry.subject, 120, "subject"), area: entry.area, sourceId: sourceId(entry.sourceId) } as const;
  });
  const library = proposed("library").map((value) => {
    const entry = pluginRecord(value, ["title", "sourceId"], "Library proposal");
    return { title: text(entry.title, 300, "Library title"), sourceId: sourceId(entry.sourceId) };
  });
  return {
    protocol: PLUGIN_PROTOCOL, invocationId: request.invocationId,
    result: { text: text(result.text, 16000, "result text"), sourceIds: [...new Set(items(result.sourceIds, 16, "result sourceIds").map(sourceId))] },
    ...(memory.length ? { memory } : {}),
    ...(library.length ? { library } : {}),
  };
}

export function parsePluginModelRequest(value: unknown, request: PluginRequest): PluginModelRequest {
  const call = pluginRecord(value, ["protocol", "invocationId", "callId", "operation", "prompt", "sourceIds"], "host call");
  if (call.protocol !== PLUGIN_PROTOCOL || call.invocationId !== request.invocationId || call.operation !== "model.generate") {
    throw new Error("host call does not match this invocation");
  }
  if (!request.grants.includes("model.generate")) throw new Error("model.generate grant is required");
  const available = new Set(request.sources.map((source) => source.id));
  const sourceIds = items(call.sourceIds, 16, "sourceIds").map((id) => {
    if (typeof id !== "string" || !available.has(id)) throw new Error("host call referred to an unavailable source");
    return id;
  });
  return {
    protocol: PLUGIN_PROTOCOL, invocationId: request.invocationId, callId: text(call.callId, 120, "call id"),
    operation: "model.generate", prompt: text(call.prompt, 8000, "prompt"), sourceIds: [...new Set(sourceIds)],
  };
}
