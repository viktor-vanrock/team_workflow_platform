import { expect, it, vi } from "vitest";

import type { DevMmAgentModel } from "../../../packages/runtime-composition/src/hermes/dev-mm-agent.ts";
import { probeDevMmAgentModel } from "../../../packages/runtime-composition/src/hermes/dev-mm-agent-probe.ts";
import { HermesModelFailure } from "../../../packages/runtime-composition/src/hermes/failure.ts";

it("checks a synthetic tool call and a synthetic result without invoking Jira", async () => {
  const model = vi.fn<DevMmAgentModel>()
    .mockResolvedValueOnce({ answer: "2" })
    .mockResolvedValueOnce({ toolCalls: [{ id: "one", name: "search_awp_jira_tasks", arguments: { key: "TEST-123" } }] })
    .mockResolvedValueOnce({ answer: "BLOCKED" });
  expect(await probeDevMmAgentModel(model, 2000)).toEqual([
    { case: "CHAT", state: "OK", httpStatus: 0 },
    { case: "TOOL_CALL", state: "OK", httpStatus: 0 },
    { case: "TOOL_RESULT", state: "OK", httpStatus: 0 },
  ]);
  expect(model.mock.calls[2]![0].messages.at(-1)).toMatchObject({ role: "tool", toolCallId: "synthetic_call" });
});

it("reports model errors and wrong answers without returning their contents", async () => {
  const model = vi.fn<DevMmAgentModel>()
    .mockResolvedValueOnce({ answer: "private text" })
    .mockRejectedValueOnce(new HermesModelFailure({ reasonCode: "MODEL_HTTP_ERROR", httpStatus: 500 }))
    .mockRejectedValueOnce(new Error("DEV_MM_AGENT_MODEL_RESPONSE_INVALID"));
  expect(await probeDevMmAgentModel(model, 2000)).toEqual([
    { case: "CHAT", state: "WRONG_ANSWER", httpStatus: 0 },
    { case: "TOOL_CALL", state: "MODEL_HTTP_ERROR", httpStatus: 500 },
    { case: "TOOL_RESULT", state: "MODEL_FORMAT_ERROR", httpStatus: 0 },
  ]);
});
