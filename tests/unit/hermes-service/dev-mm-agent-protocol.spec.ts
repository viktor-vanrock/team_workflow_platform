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

it("offers registered creation skills only when explicitly selected", async () => {
  const model = vi.fn().mockResolvedValue({ answer: "ответ" });
  const names = ["search_awp_jira_tasks", "get_task_creation_options", "find_awp_task_assignees", "get_my_latest_task_creation_status"];
  const messages = [
    { role: "user", content: "создать задачу" },
    { role: "assistant", toolCalls: [{ id: "x", name: "get_task_creation_options", arguments: {} }] },
    { role: "tool", toolCallId: "x", content: "{}" },
  ];
  await runDevMmAgentModelTurn(messages, model, 2000, names);
  expect(model.mock.calls[0]![0].tools).toEqual(names.map((name) => expect.objectContaining({ name })));
  expect(() => parseDevMmAgentMessages(messages)).toThrow("DEV_MM_AGENT_PROTOCOL_INVALID");
  await expect(runDevMmAgentModelTurn([{ role: "user", content: "hello" }], model, 2000, ["delete"]))
    .rejects.toThrow("DEV_MM_AGENT_PROTOCOL_INVALID");
  await expect(runDevMmAgentModelTurn([{ role: "user", content: "hello" }], model, 2000, [names[0], names[0]]))
    .rejects.toThrow("DEV_MM_AGENT_PROTOCOL_INVALID");
});
