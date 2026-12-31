import type { AgentToolParam } from "../knowledge/agent-tools";

function tool(name: string, description: string, params: AgentToolParam[]) {
  return { name, group: "Research", description, snippet: `${name}: ${description}`, params };
}
const query: AgentToolParam = {
  name: "query",
  type: "string",
  description: "Public search terms only. Omit private material.",
  required: true,
  maxLength: 500,
};
const url: AgentToolParam = { name: "url", type: "string", description: "Public HTTP(S) URL", required: true, maxLength: 2048 };
const tools = [
  tool("web_search", "Search the public web via Pi Web Access. Results are leads. Open sources before attributing claims.", [query]),
  tool("fetch_content", "Read a public text or HTML page with URL and access time. No local paths or credentials.", [url]),
  tool("paper_search", "Find papers by topic, title, author or DOI in OpenAlex, PubMed and Crossref. Metadata only.", [query]),
  tool("ego_read", "Read the authorized task browser without shell access. Use open then snapshot. Request handoff for login.", [
    {
      name: "action",
      type: "string",
      description: "Browser operation",
      enum: ["open", "snapshot", "status", "handoff"],
      required: true,
    },
    { ...url, required: false },
  ]),
  tool("plugin_read", "Run one enabled read-only plugin action from the supplied catalog. Supply inline content only.", [
    { name: "plugin", type: "string", description: "Plugin ID", required: true, maxLength: 80 },
    { name: "action", type: "string", description: "Action ID", required: true, maxLength: 80 },
    { name: "version", type: "string", description: "Exact registered action version", required: true, maxLength: 64 },
    {
      name: "args",
      type: "array",
      items: "string",
      description: "Ordered inline strings. Pi actions take one JSON object serialized as a string.",
      required: true,
    },
  ]),
];
export function researchTool(name: string) {
  return tools.find((tool) => tool.name === name);
}
