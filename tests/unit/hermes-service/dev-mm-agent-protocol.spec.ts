import { expect, it, vi } from "vitest";

import {
  parseDevMmAgentMessages,
  runDevMmAgentModelTurn,
} from "../../../packages/runtime-composition/src/hermes/dev-mm-agent-protocol.ts";

it("offers only the registered Jira tool and passes an authorized transcript to the model", async () => {
  const model = vi.fn().mockResolvedValue({ answer: "ответ" });
  const messages = [
    { role: "user", content: "задачи" },
    {
      role: "assistant",
      toolCalls: [{ id: "call1", name: "search_awp_jira_tasks", arguments: {} }],
    },
    { role: "tool", toolCallId: "call1", content: '{"issues":[]}' },
  ];
  await expect(runDevMmAgentModelTurn(messages, model)).resolves.toEqual({ answer: "ответ" });
  expect(model.mock.calls[0]![0].tools).toEqual([
    expect.objectContaining({ name: "search_awp_jira_tasks" }),
  ]);
  expect(model.mock.calls[0]![0].messages).toEqual(messages);
});

it("rejects unknown tools, unmatched tool responses and injected message fields", () => {
  for (const messages of [
    [{ role: "user", content: "hello", extra: true }],
    [
      { role: "user", content: "hello" },
      { role: "tool", toolCallId: "x", content: "{}" },
    ],
    [
      { role: "user", content: "hello" },
      { role: "assistant", toolCalls: [{ id: "x", name: "delete", arguments: {} }] },
    ],
    [
      { role: "user", content: "hello" },
      { role: "assistant", toolCalls: [{ id: "x", name: "search_awp_jira_tasks", arguments: {} }] },
    ],
  ])
    expect(() => parseDevMmAgentMessages(messages)).toThrow();
});
