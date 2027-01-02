import type { AgentToolParam } from "../knowledge/agent-tools";

export const pluginTools: Record<string, string> = {
  plugins__query:
    'List granted actions with {}. Call an action with {plugin,action,version,args}. Use action="drafts" for pending drafts in this task.',
  plugins__add:
    "Prepare a local draft, never send. args=[account,text,to,subject] for mail or [account,text] for X and Telegram. Use targets from query({}).",
  plugins__update: "Replace one pending draft using its id, expectedVersion and complete args, as in add. Never send.",
  plugins__delete: "Discard one pending local draft by id and expectedVersion. Never delete remote records.",
};
export function pluginParams(name: string): AgentToolParam[] {
  const query = name === "plugins__query";
  const existing = name === "plugins__update" || name === "plugins__delete";
  const params: AgentToolParam[] = [
    { name: "plugin", type: "string", maxLength: 80, required: !query, description: "Exact granted plugin ID" },
  ];
  if (query)
    params.push(
      { name: "action", type: "string", maxLength: 100, description: "Granted action or drafts" },
      { name: "version", type: "string", maxLength: 64, description: "Version returned by query({})" },
    );
  if (existing)
    params.push(
      { name: "id", type: "string", maxLength: 64, required: true, description: "Draft ID" },
      { name: "expectedVersion", type: "number", min: 1, max: 100000, required: true, description: "Current draft version" },
    );
  if (name !== "plugins__delete")
    params.push({
      name: "args",
      type: "array",
      required: !query,
      description: "Positional arguments. For Pi supply one JSON object encoded as a string.",
    });
  return params;
}
