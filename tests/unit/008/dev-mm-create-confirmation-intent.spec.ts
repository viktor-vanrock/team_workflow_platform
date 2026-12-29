import { expect, it, vi } from "vitest";

import type { DevMmAgentModel } from "../../../packages/runtime-composition/src/hermes/dev-mm-agent.ts";
import { createDevMmRemoteAgentModel } from "../../../packages/runtime-composition/src/mattermost/dev-mm-agent-remote.ts";
import { interpretDevMmCreateConfirmation } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-confirmation-intent.ts";

it("accepts only the explicit confirmation skill and fails closed on other results", async () => {
  const call = { id: "one", name: "confirm_task_creation_intent", arguments: {} };
  const model = vi.fn<DevMmAgentModel>(async () => ({ toolCalls: [call] }));
  const input = { preview: "preview", reply: "создавай", model, signal: new AbortController().signal };
  expect(await interpretDevMmCreateConfirmation(input)).toBe("CONFIRM");
  expect(model.mock.calls[0]?.[0]?.messages).toEqual([
    { role: "user", content: "Покажи подготовленную задачу для подтверждения." },
    { role: "assistant", content: "preview" }, { role: "user", content: "создавай" },
  ]);
  expect(model.mock.calls[0]?.[0]?.tools.map((tool) => tool.name)).toEqual(["confirm_task_creation_intent"]);
  expect(await interpretDevMmCreateConfirmation({ ...input, model: async () => ({ answer: "да" }) })).toBe("OTHER");
  expect(await interpretDevMmCreateConfirmation({ ...input, model: async () => ({ toolCalls: [{ ...call, arguments: { extra: true } }] }) })).toBe("OTHER");
  expect(await interpretDevMmCreateConfirmation({ ...input, model: async () => { throw new Error("unavailable"); } })).toBe("OTHER");
  await expect(interpretDevMmCreateConfirmation({ ...input, failOnUnavailable: true,
    model: async () => { throw new Error("private upstream failure"); } })).rejects.toThrow("DEV_MM_CREATE_CONFIRMATION_UNAVAILABLE");
  const controller = new AbortController();
  controller.abort();
  await expect(interpretDevMmCreateConfirmation({ ...input, failOnUnavailable: true, signal: controller.signal }))
    .rejects.toThrow("DEV_MM_CREATE_CONFIRMATION_UNAVAILABLE");
});

it("passes a long valid preview and reply separately without truncating either", async () => {
  const model = vi.fn<DevMmAgentModel>(async () => ({ toolCalls: [
    { id: "one", name: "confirm_task_creation_intent", arguments: {} },
  ] }));
  const preview = "a".repeat(3900);
  const reply = "b".repeat(200);
  expect(await interpretDevMmCreateConfirmation({ preview, reply, model, signal: new AbortController().signal }))
    .toBe("CONFIRM");
  expect(model.mock.calls[0]?.[0]?.messages).toEqual([
    { role: "user", content: "Покажи подготовленную задачу для подтверждения." },
    { role: "assistant", content: preview }, { role: "user", content: reply },
  ]);
});

it("passes the preview and reply through the real Hermes protocol adapter", async () => {
  const request = vi.fn().mockResolvedValue({ toolCalls: [
    { id: "one", name: "confirm_task_creation_intent", arguments: {} },
  ] });
  const preview = "a".repeat(3900);
  const reply = "создавай";
  const signal = new AbortController().signal;
  expect(await interpretDevMmCreateConfirmation({ preview, reply, signal, model: createDevMmRemoteAgentModel({ request }) }))
    .toBe("CONFIRM");
  expect(request).toHaveBeenCalledWith({ mode: "AGENT", messages: [
    { role: "user", content: "Покажи подготовленную задачу для подтверждения." },
    { role: "assistant", content: preview }, { role: "user", content: reply },
  ], skills: ["confirm_task_creation_intent"] }, signal);
});

it("accepts a long Cyrillic preview and confirmation through the protocol", async () => {
  const request = vi.fn().mockResolvedValue({ toolCalls: [
    { id: "one", name: "confirm_task_creation_intent", arguments: {} },
  ] });
  const preview = "я".repeat(3000);
  const reply = "б".repeat(2000);
  expect(await interpretDevMmCreateConfirmation({ preview, reply, signal: new AbortController().signal,
    model: createDevMmRemoteAgentModel({ request }) })).toBe("CONFIRM");
  expect(request).toHaveBeenCalledOnce();
});
