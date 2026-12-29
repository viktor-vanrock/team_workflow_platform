import type { DevMmAgentTool } from "./dev-mm-agent.ts";
import { devMmCreateConfirmationDefinition, devMmCreateFindAssigneesDefinition, devMmCreateOptionsDefinition, devMmCreateProposalDefinition, devMmCreateRouteDefinition, devMmCreateStatusDefinition } from "./dev-mm-create-skills.ts";
import { devMmJiraToolDefinition } from "./dev-mm-jira-skill.ts";

const definitions = new Map<string, Omit<DevMmAgentTool, "execute">>([
  devMmJiraToolDefinition,
  devMmCreateOptionsDefinition,
  devMmCreateFindAssigneesDefinition,
  devMmCreateProposalDefinition,
  devMmCreateConfirmationDefinition,
  devMmCreateStatusDefinition,
  devMmCreateRouteDefinition,
].map((definition) => [definition.name, definition]));

export function devMmAgentSkillDefinitions(names?: unknown): readonly Omit<DevMmAgentTool, "execute">[] {
  if (names === undefined) return [devMmJiraToolDefinition];
  if (!Array.isArray(names) || names.length < 1 || names.length > 20)
    throw new Error("DEV_MM_AGENT_PROTOCOL_INVALID");
  const selected = new Set<string>();
  return (names as unknown[]).map((name) => {
    if (typeof name !== "string" || selected.has(name) || !definitions.has(name))
      throw new Error("DEV_MM_AGENT_PROTOCOL_INVALID");
    selected.add(name);
    return definitions.get(name)!;
  });
}
