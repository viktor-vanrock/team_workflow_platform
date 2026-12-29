import { expect, it, vi } from "vitest";

import { readDevMmAssignIntent } from "../../../packages/runtime-composition/src/mattermost/dev-mm-assign-intent.ts";

const messages = [{ role: "user" as const, content: "В RNDB2C-123 назначь Ивашкина" }];
const model = (args: unknown) =>
  vi
    .fn()
    .mockResolvedValue({
      toolCalls: [{ id: "call-1", name: "prepare_existing_task_assignee_change", arguments: args }],
    });

it("extracts only an issue and person provided by the requester", async () => {
  expect(
    await readDevMmAssignIntent({
      messages,
      model: model({ issueKey: "RNDB2C-123", assigneeQuery: "Ивашкина" }),
    }),
  ).toEqual({ issueKey: "RNDB2C-123", assigneeQuery: "Ивашкина" });
  for (const args of [
    { issueKey: "RNDB2C-12", assigneeQuery: "Ивашкина" },
    { issueKey: "RNDB2C-123", assigneeQuery: "Петров" },
    { issueKey: "OTHER-123", assigneeQuery: "Ивашкина" },
    { issueKey: "RNDB2C-123", assigneeQuery: "Ивашкина", extra: true },
  ])
    expect(await readDevMmAssignIntent({ messages, model: model(args) })).toBeNull();
});

it("does not treat assistant text or an ordinary model answer as user intent", async () => {
  const conversation = [
    { role: "assistant" as const, content: "RNDB2C-123 Ивашкин" },
    { role: "user" as const, content: "смени исполнителя" },
  ];
  expect(
    await readDevMmAssignIntent({
      messages: conversation,
      model: model({ issueKey: "RNDB2C-123", assigneeQuery: "Ивашкин" }),
    }),
  ).toBeNull();
  expect(
    await readDevMmAssignIntent({
      messages,
      model: vi.fn().mockResolvedValue({ answer: "готово" }),
    }),
  ).toBeNull();
});
