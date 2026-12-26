import type { DevMmAgentMessage, DevMmAgentModel } from "../hermes/dev-mm-agent.ts";
import { parseDevMmAgentMessages } from "../hermes/dev-mm-agent-protocol.ts";
import { devMmAgentSkillDefinitions } from "../hermes/dev-mm-agent-skills.ts";
import { devMmJiraToolDefinition } from "../hermes/dev-mm-jira-skill.ts";

export function createDevMmRemoteAgentModel(input: {
  request: (
    payload: { mode: "AGENT"; messages: readonly DevMmAgentMessage[]; skills?: readonly string[] },
    signal: AbortSignal,
  ) => Promise<unknown>;
}): DevMmAgentModel {
  return async ({ messages, tools, signal }) => {
    const names = tools.map((tool) => tool.name);
    try {
      devMmAgentSkillDefinitions(names);
    } catch {
      throw new Error("DEV_MM_AGENT_REMOTE_INPUT_INVALID");
    }
    if (
      Buffer.byteLength(JSON.stringify({ mode: "AGENT", messages }), "utf8") > 16000
    )
      throw new Error("DEV_MM_AGENT_REMOTE_INPUT_INVALID");
    try {
      parseDevMmAgentMessages(messages, names);
    } catch {
      throw new Error("DEV_MM_AGENT_CONTEXT_LIMIT");
    }
    const value = await input.request({ mode: "AGENT", messages,
      ...(names.length === 1 && names[0] === devMmJiraToolDefinition.name ? {} : { skills: names }) }, signal);
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("DEV_MM_AGENT_REMOTE_RESPONSE_INVALID");
    const result = value as Record<string, unknown>;
    if (Object.keys(result).length === 1 && typeof result.answer === "string")
      return { answer: result.answer };
    if (
      Object.keys(result).length !== 1 ||
      !Array.isArray(result.toolCalls) ||
      result.toolCalls.length < 1 ||
      result.toolCalls.length > 4
    )
      throw new Error("DEV_MM_AGENT_REMOTE_RESPONSE_INVALID");
    return {
      toolCalls: result.toolCalls.map((entry: unknown) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry))
          throw new Error("DEV_MM_AGENT_REMOTE_RESPONSE_INVALID");
        const call = entry as Record<string, unknown>;
        if (
          Object.keys(call).length !== 3 ||
          typeof call.id !== "string" ||
          typeof call.name !== "string" || !names.includes(call.name) ||
          !call.arguments ||
          typeof call.arguments !== "object" ||
          Array.isArray(call.arguments)
        )
          throw new Error("DEV_MM_AGENT_REMOTE_RESPONSE_INVALID");
        return { id: call.id, name: call.name, arguments: call.arguments };
      }),
    };
  };
}
