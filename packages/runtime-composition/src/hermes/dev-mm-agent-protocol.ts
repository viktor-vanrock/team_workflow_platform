import { type DevMmAgentMessage, type DevMmAgentModel } from "./dev-mm-agent.ts";
import { devMmAgentSkillDefinitions } from "./dev-mm-agent-skills.ts";
import { hermesObject } from "./service-contract.ts";

export function parseDevMmAgentMessages(value: unknown, skillNames?: unknown): DevMmAgentMessage[] {
  const skills = new Set(devMmAgentSkillDefinitions(skillNames).map((skill) => skill.name));
  if (
    !Array.isArray(value) ||
    value.length < 1 ||
    value.length > 70 ||
    Buffer.byteLength(JSON.stringify(value), "utf8") > 15600
  )
    throw new Error("DEV_MM_AGENT_PROTOCOL_INVALID");
  const messages: DevMmAgentMessage[] = [];
  const pending = new Set<string>();
  const used = new Set<string>();
  for (const entry of value) {
    const item = hermesObject(entry, ["role", "content", "toolCalls", "toolCallId"]);
    if (
      (item.role === "user" || item.role === "assistant") &&
      typeof item.content === "string" &&
      Object.keys(item).length === 2 &&
      item.content.trim() &&
      item.content.length <= 4000 &&
      !pending.size
    ) {
      messages.push({ role: item.role, content: item.content });
    } else if (
      item.role === "assistant" &&
      Array.isArray(item.toolCalls) &&
      Object.keys(item).length === 2 &&
      item.toolCalls.length >= 1 &&
      item.toolCalls.length <= 4 &&
      !pending.size
    ) {
      const toolCalls = item.toolCalls.map((value: unknown) => {
        const call = hermesObject(value, ["id", "name", "arguments"]);
        if (
          Object.keys(call).length !== 3 ||
          typeof call.id !== "string" ||
          !/^[a-zA-Z0-9_-]{1,128}$/u.test(call.id) ||
          used.has(call.id) ||
          typeof call.name !== "string" ||
          !skills.has(call.name) ||
          !Object.hasOwn(call, "arguments") ||
          !call.arguments ||
          typeof call.arguments !== "object" ||
          Array.isArray(call.arguments)
        )
          throw new Error("DEV_MM_AGENT_PROTOCOL_INVALID");
        pending.add(call.id);
        used.add(call.id);
        return { id: call.id, name: call.name, arguments: call.arguments };
      });
      messages.push({ role: "assistant", toolCalls });
    } else if (
      item.role === "tool" &&
      Object.keys(item).length === 3 &&
      typeof item.toolCallId === "string" &&
      pending.delete(item.toolCallId) &&
      typeof item.content === "string" &&
      item.content.length <= 10000
    ) {
      messages.push({ role: "tool", toolCallId: item.toolCallId, content: item.content });
    } else throw new Error("DEV_MM_AGENT_PROTOCOL_INVALID");
  }
  if (messages[0]?.role !== "user" || pending.size || messages.at(-1)?.role === "assistant")
    throw new Error("DEV_MM_AGENT_PROTOCOL_INVALID");
  return messages;
}

export async function runDevMmAgentModelTurn(
  value: unknown,
  model?: DevMmAgentModel,
  timeoutMs = 2000,
  skillNames?: unknown,
) {
  const tools = devMmAgentSkillDefinitions(skillNames);
  const messages = parseDevMmAgentMessages(value, skillNames);
  if (!model || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 20000)
    throw new Error("DEV_MM_AGENT_MODEL_UNAVAILABLE");
  return await model({
    messages,
    tools,
    signal: AbortSignal.timeout(timeoutMs),
  });
}
