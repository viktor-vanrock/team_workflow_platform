import { expect, it, vi } from "vitest";

import { runDevMmCreateThreadAgent } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-thread-agent.ts";

it("limits group creation to creation tools and rechecks read results before delivery", async () => {
  let options = { projectKey: "RNDB2C" };
  const runtime = { readSkills: [
    { name: "get_task_creation_options", description: "", parameters: {}, execute: vi.fn(async () => options) },
    { name: "get_my_latest_task_creation_status", description: "", parameters: {}, execute: vi.fn() },
  ], proposal: { skill: { name: "prepare_task_creation", description: "", parameters: {}, execute: vi.fn() },
    proposal: () => null, revalidate: async () => true } };
  const model = vi.fn().mockResolvedValueOnce({ toolCalls: [{ id: "call", name: "get_task_creation_options", arguments: {} }] })
    .mockResolvedValueOnce({ answer: "Укажите название задачи." });
  const prepared = await runDevMmCreateThreadAgent({ messages: [{ role: "user", content: "создай задачу" }],
    model, runtime: runtime as never, authorize: async () => true });
  const call = model.mock.calls[0]![0] as { tools: { name: string }[] };
  expect(call.tools.map((tool) => tool.name))
    .toEqual(["get_task_creation_options", "prepare_task_creation"]);
  expect(prepared.answer).toContain("Задача ещё не создана");
  expect(prepared.answer).not.toContain("RNDB2C");
  options = { projectKey: "OTHER" };
  expect(await prepared.revalidate()).toBe(false);
});

it.each([
  ["AMBIGUOUS", "Уточните его логин"],
  ["ASSIGNEE_UNBOUND", "Не удалось подтвердить Jira-аккаунт"],
  ["ASSIGNEE_CHANGED", "Данные исполнителя изменились"],
])("reports the verified preparation state %s without trusting the model's answer", async (state, expected) => {
  const runtime = { readSkills: [], proposal: { skill: { name: "prepare_task_creation", description: "", parameters: {},
    execute: async () => ({ state }) }, proposal: () => null, revalidate: async () => true } };
  const model = vi.fn().mockResolvedValueOnce({ toolCalls: [{ id: "call", name: "prepare_task_creation", arguments: {} }] })
    .mockResolvedValueOnce({ answer: "Задача создана!" });
  const result = await runDevMmCreateThreadAgent({ messages: [{ role: "user", content: "создай задачу" }],
    model, runtime: runtime as never, authorize: async () => true });
  expect(result.answer).toContain(expected);
  expect(result.answer).toContain("Задача ещё не создана");
  expect(result.proposal).toBeUndefined();
});

it("does not prepare an assignee invented by the model or present only in a bot response", async () => {
  const execute = vi.fn();
  const runtime = { readSkills: [], proposal: { skill: { name: "prepare_task_creation", description: "", parameters: {}, execute },
    proposal: () => null, revalidate: async () => true } };
  const model = vi.fn().mockResolvedValueOnce({ toolCalls: [{ id: "call", name: "prepare_task_creation",
    arguments: { summary: "task", description: "work", assigneeQuery: "Ивашкин" } }] })
    .mockResolvedValueOnce({ answer: "Задача создана" });
  const result = await runDevMmCreateThreadAgent({ messages: [{ role: "assistant", content: "Ивашкин" },
    { role: "user", content: "Создай задачу на него" }], model, runtime: runtime as never, authorize: async () => true });
  expect(execute).not.toHaveBeenCalled();
  expect(result.answer).toContain("Уточните имя или логин исполнителя");
});

it("accepts an assignee named in the same author's earlier message", async () => {
  const execute = vi.fn(async () => ({ state: "ASSIGNEE_UNBOUND" }));
  const runtime = { readSkills: [], proposal: { skill: { name: "prepare_task_creation", description: "", parameters: {}, execute },
    proposal: () => null, revalidate: async () => true } };
  const args = { summary: "task", description: "work", assigneeQuery: "Ивашкин" };
  const model = vi.fn().mockResolvedValueOnce({ toolCalls: [{ id: "call", name: "prepare_task_creation", arguments: args }] })
    .mockResolvedValueOnce({ answer: "Уточните данные" });
  await runDevMmCreateThreadAgent({ messages: [{ role: "user", content: "Сколько задач у Ивашкина?" },
    { role: "user", content: "Создай задачу task с описанием work на него" }],
  model, runtime: runtime as never, authorize: async () => true });
  expect(execute).toHaveBeenCalledWith(args);
});

it.each([
  [{ state: "OK", candidates: [] }, "Исполнитель не найден"],
  [{ state: "OK", candidates: [{}, {}] }, "Исполнитель найден неоднозначно"],
  [{ state: "TOO_MANY" }, "Исполнитель найден неоднозначно"],
])("reports a verified assignee search result without repeating the generic prompt", async (searchResult, expected) => {
  const runtime = { readSkills: [{ name: "find_awp_task_assignees", description: "", parameters: {},
    execute: vi.fn(async () => searchResult) }], proposal: { skill: { name: "prepare_task_creation", description: "",
    parameters: {}, execute: vi.fn() }, proposal: () => null, revalidate: async () => true } };
  const model = vi.fn().mockResolvedValueOnce({ toolCalls: [{ id: "search", name: "find_awp_task_assignees",
    arguments: { query: "Ивашкин" } }] }).mockResolvedValueOnce({ answer: "Задача создана" });
  const result = await runDevMmCreateThreadAgent({ messages: [{ role: "user", content: "Название task, описание work, исполнитель Ивашкин" }],
    model, runtime: runtime as never, authorize: async () => true });
  expect(result.answer).toContain(expected);
  expect(result.answer).toContain("Задача ещё не создана");
  expect(runtime.proposal.skill.execute).not.toHaveBeenCalled();
});
