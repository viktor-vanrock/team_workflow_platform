export type DevMmAgentMessage =
  | { role: "user" | "assistant"; content: string }
  | { role: "assistant"; toolCalls: { id: string; name: string; arguments: unknown }[] }
  | { role: "tool"; toolCallId: string; content: string };

export type DevMmAgentTool = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (args: unknown) => Promise<unknown>;
};

export type DevMmAgentModel = (input: {
  messages: readonly DevMmAgentMessage[];
  tools: readonly Pick<DevMmAgentTool, "name" | "description" | "parameters">[];
  signal: AbortSignal;
}) => Promise<
  { answer: string } | { toolCalls: { id: string; name: string; arguments: unknown }[] }
>;

export async function runDevMmAgent(input: {
  messages: readonly DevMmAgentMessage[];
  tools: readonly DevMmAgentTool[];
  model: DevMmAgentModel;
  signal: AbortSignal;
}): Promise<string> {
  if (
    input.messages.length === 0 ||
    input.messages.length > 50 ||
    input.messages.at(-1)?.role !== "user" ||
    input.messages.some(
      (message) =>
        !(message.role === "user" || (message.role === "assistant" && "content" in message)) ||
        !("content" in message) ||
        typeof message.content !== "string" ||
        !message.content.trim() ||
        message.content.length > 4000,
    ) ||
    Buffer.byteLength(JSON.stringify(input.messages), "utf8") > 32000 ||
    input.tools.length > 20
  )
    throw new Error("DEV_MM_AGENT_INPUT_INVALID");
  const tools = new Map(input.tools.map((tool) => [tool.name, tool]));
  if (
    tools.size !== input.tools.length ||
    input.tools.some((tool) => !/^[a-z][a-z0-9_]{0,63}$/u.test(tool.name))
  )
    throw new Error("DEV_MM_AGENT_TOOLS_INVALID");
  const definitions = input.tools.map(({ name, description, parameters }) => ({
    name,
    description,
    parameters,
  }));
  const messages = structuredClone(input.messages) as DevMmAgentMessage[];
  const usedIds = new Set<string>();
  for (let step = 0; step < 8; step++) {
    if (input.signal.aborted) throw new Error("DEV_MM_AGENT_ABORTED");
    const response = await input.model({
      messages: structuredClone(messages),
      tools: definitions,
      signal: input.signal,
    });
    if (!response || typeof response !== "object") throw new Error("DEV_MM_AGENT_MODEL_INVALID");
    if ("answer" in response) {
      if (
        Object.keys(response).length !== 1 ||
        typeof response.answer !== "string" ||
        !response.answer.trim() ||
        response.answer.length > 4000
      )
        throw new Error("DEV_MM_AGENT_MODEL_INVALID");
      return response.answer;
    }
    if (
      !("toolCalls" in response) ||
      Object.keys(response).length !== 1 ||
      !Array.isArray(response.toolCalls) ||
      response.toolCalls.length < 1 ||
      response.toolCalls.length > 4
    )
      throw new Error("DEV_MM_AGENT_MODEL_INVALID");
    for (const call of response.toolCalls) {
      if (
        !call ||
        typeof call.id !== "string" ||
        !/^[a-zA-Z0-9_-]{1,128}$/u.test(call.id) ||
        usedIds.has(call.id) ||
        typeof call.name !== "string" ||
        !tools.has(call.name) ||
        !Object.hasOwn(call, "arguments")
      )
        throw new Error("DEV_MM_AGENT_TOOL_INVALID");
      usedIds.add(call.id);
    }
    messages.push({ role: "assistant", toolCalls: response.toolCalls });
    for (const call of response.toolCalls) {
      if (input.signal.aborted) throw new Error("DEV_MM_AGENT_ABORTED");
      const result = await tools.get(call.name)!.execute(call.arguments);
      const content = JSON.stringify(result);
      if (typeof content !== "string" || Buffer.byteLength(content, "utf8") > 32000)
        throw new Error("DEV_MM_AGENT_TOOL_RESULT_INVALID");
      messages.push({ role: "tool", toolCallId: call.id, content });
    }
    if (Buffer.byteLength(JSON.stringify(messages), "utf8") > 128000)
      throw new Error("DEV_MM_AGENT_CONTEXT_LIMIT");
  }
  throw new Error("DEV_MM_AGENT_STEP_LIMIT");
}
