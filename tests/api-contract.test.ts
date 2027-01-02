import { expect, test } from "bun:test";
import { VERSION } from "../src/config";
import { describeRoutes, openApiDocument, OPERATIONS } from "../src/openapi";
import { routes } from "../src/server";

type Json = Record<string, any>;

const routeMap = () => routes() as unknown as Record<string, unknown>;
const document = () => openApiDocument(routeMap()) as Json;
const openApiPath = (path: string) => path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");

function pointer(doc: Json, ref: string): unknown {
  const parts = ref.replace(/^#\//, "").split("/").map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
  let node: any = doc;
  for (const part of parts) node = node?.[part];
  return node;
}

function collectRefs(node: unknown, out: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) collectRefs(item, out);
    return;
  }
  if (!node || typeof node !== "object") return;
  const record = node as Json;
  if (typeof record.$ref === "string") out.add(record.$ref);
  for (const value of Object.values(record)) collectRefs(value, out);
}

/** A deliberately small JSON Schema validator: enough for the subset this document uses. */
function validate(doc: Json, schema: unknown, value: unknown, path: string): string[] {
  if (!schema || typeof schema !== "object") return [];
  const s = schema as Json;
  if (typeof s.$ref === "string") {
    const target = pointer(doc, s.$ref);
    return target === undefined ? [`${path}: unresolved ${s.$ref}`] : validate(doc, target, value, path);
  }
  if (Array.isArray(s.oneOf)) {
    const results = s.oneOf.map((branch: unknown, index: number) => validate(doc, branch, value, `${path}<oneOf:${index}>`));
    return results.some((errors: string[]) => errors.length === 0) ? [] : [`${path}: no oneOf branch matched (${value === null ? "null" : typeof value})`];
  }
  const types: string[] = Array.isArray(s.type) ? s.type : s.type ? [s.type] : [];
  if (types.length) {
    const actual = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
    const integer = types.includes("integer") && typeof value === "number" && Number.isInteger(value);
    if (!types.includes(actual) && !integer) return [`${path}: expected ${types.join("|")}, got ${actual}`];
  }
  if (s.const !== undefined && value !== s.const) return [`${path}: expected const ${JSON.stringify(s.const)}`];
  if (Array.isArray(s.enum) && !s.enum.includes(value)) return [`${path}: ${JSON.stringify(value)} is not in ${JSON.stringify(s.enum)}`];
  if (typeof value === "string") {
    if (typeof s.minLength === "number" && value.length < s.minLength) return [`${path}: shorter than ${s.minLength}`];
    if (typeof s.maxLength === "number" && value.length > s.maxLength) return [`${path}: longer than ${s.maxLength}`];
  }
  if (typeof value === "number") {
    if (typeof s.minimum === "number" && value < s.minimum) return [`${path}: below ${s.minimum}`];
    if (typeof s.maximum === "number" && value > s.maximum) return [`${path}: above ${s.maximum}`];
  }
  if (Array.isArray(value)) {
    if (!s.items) return [];
    return value.flatMap((item, index) => validate(doc, s.items, item, `${path}[${index}]`));
  }
  if (value && typeof value === "object") {
    const record = value as Json;
    const errors: string[] = [];
    for (const key of Array.isArray(s.required) ? s.required : []) {
      if (!(key in record)) errors.push(`${path}.${key}: missing required field`);
    }
    for (const [key, child] of Object.entries(record)) {
      if (s.properties && key in s.properties) errors.push(...validate(doc, s.properties[key], child, `${path}.${key}`));
      else if (s.additionalProperties && typeof s.additionalProperties === "object") errors.push(...validate(doc, s.additionalProperties, child, `${path}.${key}`));
      else if (s.additionalProperties === false) errors.push(`${path}.${key}: additional property is not allowed`);
    }
    return errors;
  }
  return [];
}

function examples(node: unknown, path: string, doc: Json): { path: string; schema: unknown; example: unknown }[] {
  if (Array.isArray(node)) return node.flatMap((item, index) => examples(item, `${path}[${index}]`, doc));
  if (!node || typeof node !== "object") return [];
  const record = node as Json;
  const found = record.example !== undefined && record.schema ? [{ path, schema: record.schema, example: record.example }] : [];
  for (const [key, value] of Object.entries(record)) {
    if (key === "example") continue;
    found.push(...examples(value, `${path}.${key}`, doc));
  }
  return found;
}

test("operation metadata covers exactly the served routes, with no stale entries", () => {
  const served = describeRoutes(routeMap()).map((descriptor) => `${descriptor.method} ${openApiPath(descriptor.path)}`);
  expect(Object.keys(OPERATIONS).sort()).toEqual(served.sort());
});

test("every served API route is documented exactly once, with no stale paths", () => {
  const doc = document();
  const descriptors = describeRoutes(routeMap());
  const documented: string[] = [];
  for (const descriptor of descriptors) {
    const path = openApiPath(descriptor.path);
    const operation = doc.paths[path]?.[descriptor.method.toLowerCase()];
    expect(operation, `${descriptor.method} ${descriptor.path} is missing from the contract`).toBeDefined();
    documented.push(`${descriptor.method} ${path}`);
  }
  const actual: string[] = [];
  for (const [path, item] of Object.entries(doc.paths as Json)) {
    for (const method of Object.keys(item as Json)) actual.push(`${method.toUpperCase()} ${path}`);
  }
  expect(actual.sort()).toEqual(documented.sort());
  expect(new Set(documented).size).toBe(documented.length);
});

test("documented scope, security and SSE details match the served handlers", () => {
  const doc = document();
  for (const descriptor of describeRoutes(routeMap())) {
    const path = openApiPath(descriptor.path);
    const operation = doc.paths[path]?.[descriptor.method.toLowerCase()] as Json;
    expect(operation["x-vicbot-scope"], `${descriptor.method} ${descriptor.path}`).toBe(descriptor.scope);
    if (descriptor.scope === "open") {
      expect(operation.security).toEqual([]);
    } else {
      expect(operation.security).toEqual([{ bearerAuth: [] }, { queryToken: [] }]);
      expect(operation.responses["401"]).toBeDefined();
    }
    expect(operation.responses["403"]).toBeDefined();
    expect(operation.responses["200"]).toBeDefined();
    if (descriptor.method !== "GET") expect(operation.responses["503"]).toBeDefined();
  }

  const full = describeRoutes(routeMap()).filter((route) => route.scope === "full").map((route) => `${route.method} ${route.path}`);
  expect(full.sort()).toEqual(
    [
      "DELETE /v1/academic-access",
      "GET /v1/academic-access",
      "GET /v1/tasks/:id/delivery-file",
      "GET /v1/devices",
      'GET /v1/objectives','POST /v1/objectives',
      'GET /v1/workflows','POST /v1/workflows','GET /v1/ideas','POST /v1/ideas',
      "GET /v1/connections",
      "GET /v1/connections/drafts",
      "POST /v1/connections/drafts",
      "GET /v1/connections/references",
      "POST /v1/connections/references",
      "GET /v1/extensions",
      "POST /v1/extensions",
      "GET /v1/followups",
      "PUT /v1/followups",
      "GET /v1/devices/direct",
      "GET /v1/devices/relay",
      "GET /v1/network",
      "POST /v1/network",
      "GET /v1/models/providers",
      "POST /v1/models/providers",
      "POST /v1/models/providers/import",
      "DELETE /v1/models/providers/:id",
      "GET /v1/memory/proposals/:id/review",
      "GET /v1/knowledge/candidates",
      "GET /v1/memory/forget",
      "GET /v1/system/logs",
      "GET /v1/wecom-kf/pair",
      "POST /v1/wecom-kf/pair",
      "DELETE /v1/wecom-kf/pair",
      "POST /v1/devices/:id/revoke",
      "POST /v1/devices/code",
      "POST /v1/devices/direct",
      "POST /v1/devices/relay",
      "POST /v1/harness/:id/disable",
      "POST /v1/harness/:id/enable",
      "POST /v1/harness/reload",
      "PUT /v1/content/policy",
      "PUT /v1/harness/roles",
      "POST /v1/models/policy",
      "PUT /v1/models",
      "PUT /v1/harness/settings",
      "PUT /v1/market/wechat-connection",
      "POST /v1/mail",
      "PUT /v1/market/alarms",
      "PUT /v1/market/library-import",
      "PUT /v1/market/xhs",
      "PUT /v1/market/telegram",
      "POST /v1/market/telegram",
      "POST /v1/market/telegram/sources",
      "GET /v1/market/telegram/user",
      "POST /v1/market/telegram/user",
      "POST /v1/market/telegram/source-watches",
      "PUT /v1/market/feishu",
      "POST /v1/market/feishu",
      "PUT /v1/market/x",
      "POST /v1/market/x",
      "POST /v1/library/cards",
      "POST /v1/library/import",
      "POST /v1/knowledge/candidates",
      "POST /v1/knowledge/extract",
      "POST /v1/memory/forget",
      "POST /v1/alarms",
      "POST /v1/alarms/:id/pause",
      "POST /v1/alarms/:id/resume",
      "POST /v1/alarms/:id/delete",
      "GET /v1/telemetry",
      "POST /v1/update/apply",
      "POST /v1/update/check",
      "POST /v1/update/install",
      "POST /v1/library/:id/check",
      "POST /v1/telemetry/disable",
      "POST /v1/telemetry/enable",
      "POST /v1/watches",
      "POST /v1/watches/:id/delete",
      "POST /v1/watches/:id/delivery",
      "POST /v1/watches/:id/pause",
      "POST /v1/watches/:id/resume",
    ].sort(),
  );

  const stream = doc.paths["/v1/stream"].get as Json;
  expect(stream.responses["200"].content["text/event-stream"]).toBeDefined();
  expect(stream.parameters).toContainEqual(expect.objectContaining({ name: "cursor", in: "query" }));
  expect(stream.description).toContain("BusMessage");
  expect(stream.description).toContain("ping");
});

test("operation ids are unique and every operation carries client-facing prose", () => {
  const doc = document();
  const ids: string[] = [];
  for (const [path, item] of Object.entries(doc.paths as Json)) {
    for (const [method, operation] of Object.entries(item as Json)) {
      const op = operation as Json;
      expect(op.operationId, `${method} ${path}`).toMatch(/^[a-z][A-Za-z0-9]+$/);
      expect(op.summary?.length, `${method} ${path}`).toBeGreaterThan(3);
      expect(op.tags, `${method} ${path}`).toHaveLength(1);
      expect(op.description?.length, `${method} ${path}`).toBeGreaterThan(40);
      ids.push(op.operationId);
    }
  }
  expect(new Set(ids).size).toBe(ids.length);
  expect(doc.info.version).toBe(VERSION);
  expect(doc.openapi).toBe("3.1.0");
});

test("every $ref resolves and every example satisfies its schema", () => {
  const doc = document();
  const refs = new Set<string>();
  collectRefs(doc, refs);
  expect(refs.size).toBeGreaterThan(100);
  for (const ref of refs) expect(pointer(doc, ref), `unresolved ${ref}`).toBeDefined();

  const found = examples(doc, "doc", doc);
  expect(found.length).toBeGreaterThan(8);
  for (const { path, schema, example } of found) {
    expect(validate(doc, schema, example, path), path).toEqual([]);
  }
});

test("the contract is served openly and is identical to the in-process document", async () => {
  const doc = document();
  const route = (routes() as Json)["/v1/openapi.json"] as (req: Request, server: never) => Promise<Response>;
  const server = { requestIP: () => ({ address: "203.0.113.9" }) } as never;
  const req = new Request("http://127.0.0.1:7420/v1/openapi.json", { headers: { host: "127.0.0.1:7420" } });
  const response = await route(req, server);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("application/json");
  expect(await response.json()).toEqual(JSON.parse(JSON.stringify(doc)));
});

test("the contract names the stable public schemas and the versioned evidence format", () => {
  const doc = document();
  const schemas = doc.components.schemas as Json;
  for (const name of [
    "Task",
    "TaskDetail",
    "ThreadRow",
    "Card",
    "DecisionView",
    "SavedSource",
    "LibraryView",
    "PaperLookupResult",
    "UsageView",
    "EvidenceBundle",
    "MarketView",
    "WatchView",
    "WatchSourceMemory",
    "Attachment",
    "AttachmentsView",
    "ArticleMetadata",
    "ArticlePaper",
    "ArticleEvidence",
    "ArticleRecovery",
    "ArticleUnderstanding",
    "ArticleMemoryStatus",
    "ArticleDetail",
    "Device",
    "EventRequest",
    "Error",
  ]) {
    expect(schemas[name], name).toBeDefined();
  }
  expect(schemas.EvidenceBundle.properties.format.const).toBe("vicbot.evidence/1.2");
  expect(schemas.MarketPack.properties.format.const).toBe("vicbot.pack/1");
  expect(doc.components.securitySchemes.bearerAuth.scheme).toBe("bearer");
  expect(doc.components.securitySchemes.queryToken.in).toBe("query");
  expect((schemas.ArticleDetail.properties.understandingTask as Json).type).toEqual(["object", "null"]);
  expect((schemas.WechatArticleView.properties as Json).record).toBeUndefined();
  expect((schemas.WechatArticleView.properties as Json).html).toBeUndefined();
  expect((schemas.WechatArticleView.properties as Json).text).toBeUndefined();
  expect((schemas.ArticleUnderstandInput.properties as Json).force.type).toBe("boolean");
});

test("array responses and nullable references use valid JSON Schema", () => {
  const doc = document();
  const schemas = doc.components.schemas as Json;
  const problems: string[] = [];
  const walk = (node: unknown, path: string) => {
    if (Array.isArray(node)) return node.forEach((item, index) => walk(item, `${path}[${index}]`));
    if (!node || typeof node !== "object") return;
    const record = node as Json;
    if (typeof record.type === "string" || Array.isArray(record.type)) {
      const types = Array.isArray(record.type) ? record.type : [record.type];
      for (const type of types) if (typeof type !== "string") problems.push(`${path}: invalid type ${JSON.stringify(type)}`);
    }
    for (const [key, value] of Object.entries(record)) walk(value, `${path}.${key}`);
  };
  walk(schemas, "schemas");
  expect(problems).toEqual([]);

  const listSchema = (path: string) => (doc.paths[path].get as Json).responses["200"].content["application/json"].schema;
  expect(listSchema("/v1/tasks")).toEqual({ type: "array", items: { $ref: "#/components/schemas/Task" } });
  expect(listSchema("/v1/thread")).toEqual({ type: "array", items: { $ref: "#/components/schemas/ThreadRow" } });
  expect(listSchema("/v1/cards")).toEqual({ type: "array", items: { $ref: "#/components/schemas/Card" } });
  expect(listSchema("/v1/templates")).toEqual({ type: "array", items: { $ref: "#/components/schemas/TemplateRow" } });
  expect(listSchema("/v1/devices")).toEqual({ type: "array", items: { $ref: "#/components/schemas/Device" } });

  const upload = doc.paths["/v1/attachments"].post as Json;
  expect(upload.parameters).toContainEqual(expect.objectContaining({ name: "x-vicbot-name", in: "header", required: true }));
  expect(upload.requestBody.content["application/octet-stream"].schema).toEqual({ type: "string", format: "binary" });
});

test("request bodies document the fields the handlers actually read", () => {
  const doc = document();
  const body = (path: string) => (doc.paths[path].post as Json).requestBody.content["application/json"].schema.$ref.split("/").pop() as string;
  const properties = (name: string) => Object.keys((doc.components.schemas[name] as Json).properties);
  expect(properties(body("/v1/library"))).toEqual(
    expect.arrayContaining(["url", "title", "note", "tags", "taskId", "origin", "originDetail", "authors", "year", "venue", "doi", "metadataSource", "articleMetadata", "articlePaper", "articleEvidence", "articleContentPath", "articleRecovery", "articleUnderstanding", "articleMemory", "understandingTaskId"]),
  );
  expect(properties(body("/v1/library/cards"))).toEqual(["action"]);
  expect(properties(body("/v1/library/lookup"))).toEqual(["query"]);
  expect(properties(body("/v1/library/{id}/update"))).toEqual(expect.arrayContaining(["title", "note", "tags", "authors", "year", "venue", "doi"]));
  expect(properties(body("/v1/market/{id}/enable"))).toEqual(["enabled"]);
  expect(properties(body("/v1/watches"))).toEqual(expect.arrayContaining(["goal", "cadence", "at", "weekday", "delivery"]));
  expect(properties(body("/v1/watches/{id}/delivery"))).toEqual(["delivery"]);
  expect(properties(body("/v1/devices/code"))).toEqual(["scope", "official"]);
  expect(properties(body("/v1/devices/pair"))).toEqual(["code", "name"]);
  const settings = doc.paths["/v1/harness/settings"].put as Json;
  expect(settings.requestBody.content["application/json"].schema.$ref).toBe("#/components/schemas/HarnessPreferenceInput");
  expect(properties("HarnessPreferenceInput")).toEqual(["route", "effort", "id"]);
  expect((doc.components.schemas.EventRequest as Json).oneOf).toHaveLength(25);
  expect((doc.components.schemas.EventRequest as Json).oneOf.find((schema: Json) => schema.properties.type.const === 'talk.context.revoke')?.required).toEqual(['type','id','conversationId']);
});
