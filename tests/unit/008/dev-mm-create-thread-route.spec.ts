import { expect, it } from "vitest";

import { isDevMmCreateThreadTurn } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-thread-route.ts";

it("routes only a valid, single selection tool call to creation", async () => {
  const messages = [{ role: "user" as const, content: "создай задачу" }];
  const route = (result: unknown) => isDevMmCreateThreadTurn({ messages, model: async () => result as never });
  expect(await route({ toolCalls: [{ id: "call", name: "select_task_creation_conversation", arguments: {} }] })).toBe(true);
  expect(await route({ answer: "нет" })).toBe(false);
  expect(await route({ toolCalls: [{ id: "call", name: "select_task_creation_conversation", arguments: { extra: 1 } }] })).toBe(false);
  expect(await route({ toolCalls: [{ id: "call", name: "other", arguments: {} }] })).toBe(false);
  expect(await route({ toolCalls: [] })).toBe(false);
});
