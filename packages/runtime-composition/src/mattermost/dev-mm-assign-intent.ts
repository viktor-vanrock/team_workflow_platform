import type { DevMmAgentMessage, DevMmAgentModel, DevMmAgentTool } from "../hermes/dev-mm-agent.ts";

const definition: Omit<DevMmAgentTool, "execute"> = {
  name: "prepare_existing_task_assignee_change",
  description:
    "Select only when this user requests changing the assignee of an existing Jira task and has supplied both its exact key and the desired person's name or login in the user's own messages. Copy those values verbatim. A reference such as 'на него' may refer only to an unambiguous person named by this user; do not guess if several people are possible. Do not select creation, search, questions, or another person's request. This only prepares a preview and does not change Jira.",
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      issueKey: { type: "string" },
      assigneeQuery: { type: "string" },
    },
    required: ["issueKey", "assigneeQuery"],
  },
};

export async function readDevMmAssignIntent(input: {
  messages: readonly DevMmAgentMessage[];
  model: DevMmAgentModel;
}): Promise<{ issueKey: string; assigneeQuery: string } | null> {
  if (
    !input.messages.length ||
    input.messages.length > 30 ||
    input.messages.at(-1)?.role !== "user" ||
    input.messages.some(
      (message) =>
        !(message.role === "user" || (message.role === "assistant" && "content" in message)) ||
        !("content" in message) ||
        typeof message.content !== "string" ||
        !message.content.trim() ||
        message.content.length > 4000,
    ) ||
    Buffer.byteLength(JSON.stringify(input.messages), "utf8") > 32000
  )
    throw new Error("DEV_MM_ASSIGN_INTENT_INPUT_INVALID");
  const response = await input.model({
    messages: input.messages,
    tools: [definition],
    signal: AbortSignal.timeout(23000),
  });
  if (
    !response ||
    !("toolCalls" in response) ||
    Object.keys(response).length !== 1 ||
    !Array.isArray(response.toolCalls) ||
    response.toolCalls.length !== 1
  )
    return null;
  const call = response.toolCalls[0];
  if (
    !call ||
    Object.keys(call).length !== 3 ||
    call.name !== definition.name ||
    typeof call.id !== "string" ||
    !/^[a-zA-Z0-9_-]{1,128}$/u.test(call.id) ||
    !call.arguments ||
    typeof call.arguments !== "object" ||
    Array.isArray(call.arguments) ||
    Object.keys(call.arguments).sort().join(",") !== "assigneeQuery,issueKey"
  )
    return null;
  const { issueKey, assigneeQuery } = call.arguments as Record<string, unknown>;
  if (
    typeof issueKey !== "string" ||
    !/^RNDB2C-[1-9][0-9]{0,15}$/iu.test(issueKey) ||
    typeof assigneeQuery !== "string" ||
    assigneeQuery.trim() !== assigneeQuery ||
    assigneeQuery.length < 2 ||
    assigneeQuery.length > 128 ||
    /[\p{Cc}\p{Cf}]/u.test(assigneeQuery)
  )
    return null;
  const userMessages = input.messages.filter(
    (message): message is { role: "user"; content: string } =>
      message.role === "user" && "content" in message,
  );
  const keyPattern = new RegExp(`(?<![a-zA-Z0-9-])${issueKey}(?![a-zA-Z0-9-])`, "iu");
  if (
    !userMessages.some((message) => keyPattern.test(message.content)) ||
    !userMessages.some((message) =>
      message.content.toLocaleLowerCase("ru").includes(assigneeQuery.toLocaleLowerCase("ru")),
    )
  )
    return null;
  return { issueKey: issueKey.toUpperCase(), assigneeQuery };
}
