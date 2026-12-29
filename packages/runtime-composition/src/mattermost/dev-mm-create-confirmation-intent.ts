import type { DevMmAgentModel } from "../hermes/dev-mm-agent.ts";
import { devMmCreateConfirmationDefinition } from "../hermes/dev-mm-create-skills.ts";

export async function interpretDevMmCreateConfirmation(input: {
  preview: string;
  reply: string;
  model: DevMmAgentModel;
  signal: AbortSignal;
  failOnUnavailable?: boolean;
}): Promise<"CONFIRM" | "OTHER"> {
  if (input.signal.aborted && input.failOnUnavailable) throw new Error("DEV_MM_CREATE_CONFIRMATION_UNAVAILABLE");
  if (typeof input.preview !== "string" || !input.preview.trim() || input.preview.length > 4000 ||
    typeof input.reply !== "string" || !input.reply.trim() || input.reply.length > 2000 || input.signal.aborted)
    return "OTHER";
  try {
    const result = await input.model({
      messages: [{ role: "user", content: "Покажи подготовленную задачу для подтверждения." },
        { role: "assistant", content: input.preview }, { role: "user", content: input.reply }],
      tools: [devMmCreateConfirmationDefinition],
      signal: input.signal,
    });
    if (input.signal.aborted && input.failOnUnavailable) throw new Error("DEV_MM_CREATE_CONFIRMATION_UNAVAILABLE");
    if (!result || !("toolCalls" in result) || Object.keys(result).length !== 1 ||
      !Array.isArray(result.toolCalls) || result.toolCalls.length !== 1) return "OTHER";
    const call = result.toolCalls[0];
    if (!call || call.name !== devMmCreateConfirmationDefinition.name || typeof call.id !== "string" ||
      !/^[a-zA-Z0-9_-]{1,128}$/u.test(call.id) || !call.arguments || typeof call.arguments !== "object" ||
      Array.isArray(call.arguments) || Object.keys(call.arguments).length !== 0 || Object.keys(call).length !== 3)
      return "OTHER";
    return input.signal.aborted ? "OTHER" : "CONFIRM";
  } catch {
    if (input.failOnUnavailable) throw new Error("DEV_MM_CREATE_CONFIRMATION_UNAVAILABLE");
    return "OTHER";
  }
}
