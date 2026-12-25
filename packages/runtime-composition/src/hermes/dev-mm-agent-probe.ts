import type { DevMmAgentMessage, DevMmAgentModel } from "./dev-mm-agent.ts";
import { runDevMmAgentModelTurn } from "./dev-mm-agent-protocol.ts";
import { modelFailure } from "./failure.ts";

export type DevMmAgentProbeResult = {
  case: "CHAT" | "TOOL_CALL" | "TOOL_RESULT";
  state: "OK" | "WRONG_ANSWER" | "MODEL_FORMAT_ERROR" | ReturnType<typeof modelFailure>["reasonCode"];
  httpStatus: number;
};

export async function probeDevMmAgentModel(model: DevMmAgentModel, timeoutMs: number): Promise<DevMmAgentProbeResult[]> {
  const cases: { name: DevMmAgentProbeResult["case"]; messages: DevMmAgentMessage[];
    valid: (result: Awaited<ReturnType<DevMmAgentModel>>) => boolean }[] = [
    { name: "CHAT", messages: [{ role: "user", content: "Сколько будет 1+1? Ответь только числом." }],
      valid: (result) => "answer" in result && /^2[.!]?$/u.test(result.answer.trim()) },
    { name: "TOOL_CALL", messages: [{ role: "user", content: "Найди в Jira текущий статус задачи TEST-123 с меткой awp через доступный инструмент." }],
      valid: (result) => "toolCalls" in result && result.toolCalls.some((call) =>
        call.name === "search_awp_jira_tasks" && !!call.arguments && typeof call.arguments === "object" &&
        !Array.isArray(call.arguments) && (call.arguments as Record<string, unknown>).key === "TEST-123") },
    { name: "TOOL_RESULT", messages: [
      { role: "user", content: "Какой статус задачи TEST-123? Ответь только названием статуса." },
      { role: "assistant", toolCalls: [{ id: "synthetic_call", name: "search_awp_jira_tasks", arguments: { key: "TEST-123" } }] },
      { role: "tool", toolCallId: "synthetic_call", content: JSON.stringify({ issues: [{ key: "TEST-123", summary: "Synthetic", status: "BLOCKED", assignee: null }], nextStartAt: null, hasMore: false }) },
    ], valid: (result) => "answer" in result && /^BLOCKED[.!]?$/iu.test(result.answer.trim()) },
  ];
  const results: DevMmAgentProbeResult[] = [];
  for (const test of cases) {
    try {
      const result = await runDevMmAgentModelTurn(test.messages, model, timeoutMs);
      results.push({ case: test.name, state: test.valid(result) ? "OK" : "WRONG_ANSWER", httpStatus: 0 });
    } catch (error) {
      if (error instanceof Error && ["DEV_MM_AGENT_MODEL_RESPONSE_INVALID", "DEV_MM_AGENT_PROTOCOL_INVALID", "HERMES_CONTRACT_INVALID"].includes(error.message)) {
        results.push({ case: test.name, state: "MODEL_FORMAT_ERROR", httpStatus: 0 });
      } else {
        const failure = modelFailure(error, error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name));
        results.push({ case: test.name, state: failure.reasonCode, httpStatus: failure.httpStatus ?? 0 });
      }
    }
  }
  return results;
}
