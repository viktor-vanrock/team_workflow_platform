import type { DevMmAgentMessage, DevMmAgentModel } from "../hermes/dev-mm-agent.ts";
import { devMmCreateRouteDefinition } from "../hermes/dev-mm-create-skills.ts";

export async function isDevMmCreateThreadTurn(input: {
  messages: readonly DevMmAgentMessage[];
  model: DevMmAgentModel;
}): Promise<boolean> {
  const result = await input.model({ messages: input.messages, tools: [devMmCreateRouteDefinition],
    signal: AbortSignal.timeout(23000) });
  if (!result || !("toolCalls" in result) || Object.keys(result).length !== 1 ||
    !Array.isArray(result.toolCalls) || result.toolCalls.length !== 1) return false;
  const call = result.toolCalls[0];
  return !!call && call.name === devMmCreateRouteDefinition.name && typeof call.id === "string" &&
    /^[a-zA-Z0-9_-]{1,128}$/u.test(call.id) && !!call.arguments && typeof call.arguments === "object" &&
    !Array.isArray(call.arguments) && Object.keys(call.arguments).length === 0 && Object.keys(call).length === 3;
}
