import { expect, it, vi } from "vitest";

import type { DevMmAgentModel } from "../../../packages/runtime-composition/src/hermes/dev-mm-agent.ts";
import { createDevMmCreateReadSkills } from "../../../packages/runtime-composition/src/hermes/dev-mm-create-skills.ts";
import { createDevMmAgentBridge, createDevMmPreparedAgentBridge } from "../../../packages/runtime-composition/src/mattermost/dev-mm-agent-bridge.ts";

it("passes the Jira tool result back to Hermes and rechecks access", async () => {
  const authorize = vi.fn().mockResolvedValue(true);
  const search = vi
    .fn()
    .mockResolvedValue({
      startAt: 0,
      total: 1,
      issues: [
        {
          key: "AWP-1",
          fields: { labels: ["awp"], summary: "Task", status: { name: "Open" }, assignee: null },
        },
      ],
    });
  const model = vi
    .fn<DevMmAgentModel>()
    .mockResolvedValueOnce({
      toolCalls: [{ id: "one", name: "search_awp_jira_tasks", arguments: {} }],
    })
    .mockResolvedValueOnce({ answer: "Open" });
  const run = createDevMmAgentBridge({
    model,
    search,
    authorize,
    renew: vi.fn().mockResolvedValue(undefined),
  });
  await expect(run([{ role: "user", content: "какой статус" }])).resolves.toBe("Open");
  expect(model.mock.calls[1]![0].messages.at(-1)).toEqual(
    expect.objectContaining({ role: "tool", content: expect.stringContaining("Open") }),
  );
  expect(authorize).toHaveBeenCalledTimes(6);
  expect(search).toHaveBeenCalledTimes(2);
});

it("does not return an answer if Jira facts change while the model responds", async () => {
  const issue = {
    key: "AWP-1",
    fields: { labels: ["awp"], summary: "Task", status: { name: "Open" }, assignee: null },
  };
  const search = vi.fn()
    .mockResolvedValueOnce({ startAt: 0, total: 1, issues: [issue] })
    .mockResolvedValueOnce({ startAt: 0, total: 1, issues: [{ ...issue, fields: { ...issue.fields, status: { name: "Done" } } }] });
  const model = vi.fn<DevMmAgentModel>()
    .mockResolvedValueOnce({ toolCalls: [{ id: "one", name: "search_awp_jira_tasks", arguments: {} }] })
    .mockResolvedValueOnce({ answer: "Open" });
  const run = createDevMmAgentBridge({ model, search, authorize: vi.fn().mockResolvedValue(true), renew: vi.fn() });
  await expect(run([{ role: "user", content: "статус" }])).rejects.toThrow("JIRA_CHANGED");
});

it("does not return an answer if the awp label is removed", async () => {
  const issue = {
    key: "AWP-1",
    fields: { labels: ["awp"], summary: "Task", status: { name: "Open" }, assignee: null },
  };
  const search = vi.fn()
    .mockResolvedValueOnce({ startAt: 0, total: 1, issues: [issue] })
    .mockResolvedValueOnce({ startAt: 0, total: 1, issues: [{ ...issue, fields: { ...issue.fields, labels: [] } }] });
  const model = vi.fn<DevMmAgentModel>()
    .mockResolvedValueOnce({ toolCalls: [{ id: "one", name: "search_awp_jira_tasks", arguments: {} }] })
    .mockResolvedValueOnce({ answer: "Open" });
  const run = createDevMmAgentBridge({ model, search, authorize: vi.fn().mockResolvedValue(true), renew: vi.fn() });
  await expect(run([{ role: "user", content: "статус" }])).rejects.toThrow("RESPONSE_INVALID");
});

it("does not return the answer when access changes while Hermes is responding", async () => {
  const authorize = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  const run = createDevMmAgentBridge({
    model: vi.fn().mockResolvedValue({ answer: "hello" }),
    search: vi.fn(),
    authorize,
    renew: vi.fn().mockResolvedValue(undefined),
  });
  await expect(run([{ role: "user", content: "hello" }])).rejects.toThrow("ACCESS_DENIED");
});

it("logs only fixed error codes and not the request or provider error", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const run = createDevMmAgentBridge({ model: vi.fn().mockRejectedValue(new Error("private-token")),
      search: vi.fn(), authorize: vi.fn().mockResolvedValue(true), renew: vi.fn() });
    await expect(run([{ role: "user", content: "private-question" }])).rejects.toThrow();
    expect(log).toHaveBeenCalledWith("DEV_MM_AGENT_FLOW stage=MODEL code=OTHER");
    expect(log.mock.calls.flat().join(" ")).not.toContain("private-");
  } finally { log.mockRestore(); }
});

it("propagates and rechecks inherited Jira evidence even without a new tool call", async () => {
  const issue = { key: "AWP-1", fields: { labels: ["awp"], summary: "Task", status: { name: "Open" }, assignee: null } };
  const search = vi.fn().mockResolvedValue({ startAt: 0, total: 1, issues: [issue] });
  const model = vi.fn<DevMmAgentModel>()
    .mockResolvedValueOnce({ toolCalls: [{ id: "one", name: "search_awp_jira_tasks", arguments: {} }] })
    .mockResolvedValueOnce({ answer: "Open" })
    .mockResolvedValueOnce({ answer: "Still open" });
  const prepare = createDevMmPreparedAgentBridge({ model, search, authorize: vi.fn().mockResolvedValue(true), renew: vi.fn() });
  const first = await prepare([{ role: "user", content: "задачи" }]);
  const second = await prepare([{ role: "user", content: "задачи" }, { role: "assistant", content: first.answer },
    { role: "user", content: "статус?" }], first.evidence);
  expect(second.evidence).toEqual(first.evidence);
  search.mockResolvedValue({ startAt: 0, total: 1, issues: [{ ...issue, fields: { ...issue.fields, labels: [] } }] });
  await expect(second.revalidate()).rejects.toThrow("RESPONSE_INVALID");
  const previousCalls = model.mock.calls.length;
  await expect(prepare([{ role: "user", content: "продолжение" }], first.evidence)).rejects.toThrow("RESPONSE_INVALID");
  expect(model).toHaveBeenCalledTimes(previousCalls);
});

it("removes stale assistant answers before asking Hermes to handle the original questions", async () => {
  const issue = { key: "AWP-1", fields: { labels: ["awp"], summary: "Task", status: { name: "Open" }, assignee: null } };
  const search = vi.fn().mockResolvedValue({ startAt: 0, total: 1, issues: [issue] });
  const model = vi.fn<DevMmAgentModel>()
    .mockResolvedValueOnce({ toolCalls: [{ id: "one", name: "search_awp_jira_tasks", arguments: {} }] })
    .mockResolvedValueOnce({ answer: "Open" });
  const prepare = createDevMmPreparedAgentBridge({ model, search, authorize: vi.fn().mockResolvedValue(true), renew: vi.fn() });
  const first = await prepare([{ role: "user", content: "задачи" }]);
  search.mockResolvedValue({ startAt: 0, total: 1, issues: [{ ...issue, fields: { ...issue.fields, status: { name: "Done" } } }] });
  model.mockResolvedValueOnce({ toolCalls: [{ id: "two", name: "search_awp_jira_tasks", arguments: {} }] })
    .mockResolvedValueOnce({ answer: "Done" });
  const next = await prepare([{ role: "user", content: "задачи" }, { role: "assistant", content: "Open" },
    { role: "user", content: "статус?" }], first.evidence);
  expect(model.mock.calls[2]![0].messages).toEqual([{ role: "user", content: "задачи" }, { role: "user", content: "статус?" }]);
  expect(next.answer).toBe("Done");
  expect(next.evidence).not.toEqual(first.evidence);
});

it("tracks creation skill evidence and checks it before delivery and on the next turn", async () => {
  const options = vi.fn().mockResolvedValue({ projectKey: "TEST", priorities: [{ id: "1", name: "High" }] });
  const skills = createDevMmCreateReadSkills({ authorize: vi.fn().mockResolvedValue(true), options,
    findAssignees: vi.fn() });
  const model = vi.fn<DevMmAgentModel>()
    .mockResolvedValueOnce({ toolCalls: [{ id: "one", name: "get_task_creation_options", arguments: {} }] })
    .mockResolvedValueOnce({ answer: "High" });
  const prepare = createDevMmPreparedAgentBridge({ model, search: vi.fn(), authorize: vi.fn().mockResolvedValue(true),
    renew: vi.fn(), creationReadSkills: skills });
  const result = await prepare([{ role: "user", content: "приоритеты?" }]);
  expect(result.evidence).toEqual([expect.objectContaining({ skill: "get_task_creation_options" })]);
  expect(options).toHaveBeenCalledTimes(2);
  options.mockResolvedValue({ projectKey: "TEST", priorities: [{ id: "2", name: "Low" }] });
  await expect(result.revalidate()).rejects.toThrow("JIRA_CHANGED");
  model.mockResolvedValueOnce({ answer: "уточните" });
  await prepare([{ role: "user", content: "приоритеты?" }, { role: "assistant", content: "High" },
    { role: "user", content: "дальше" }], result.evidence);
  expect(model.mock.calls[2]![0].messages).toEqual([{ role: "user", content: "приоритеты?" },
    { role: "user", content: "дальше" }]);
});

it("rejects unknown inherited skill evidence without running a tool", async () => {
  const model = vi.fn<DevMmAgentModel>();
  const prepare = createDevMmPreparedAgentBridge({ model, search: vi.fn(),
    authorize: vi.fn().mockResolvedValue(true), renew: vi.fn() });
  await expect(prepare([{ role: "user", content: "тест" }],
    [{ skill: "unknown", args: {}, resultDigest: "a".repeat(64) }])).rejects.toThrow("EVIDENCE_INVALID");
  expect(model).not.toHaveBeenCalled();
});

it("revalidates the creation status before delivering an answer", async () => {
  const execute = vi.fn().mockResolvedValue({ state: "QUEUED" });
  const model = vi.fn<DevMmAgentModel>()
    .mockResolvedValueOnce({ toolCalls: [{ id: "one", name: "get_my_latest_task_creation_status", arguments: {} }] })
    .mockResolvedValueOnce({ answer: "Задача создана RNDB2C-1" });
  const prepare = createDevMmPreparedAgentBridge({ model, search: vi.fn(), authorize: vi.fn().mockResolvedValue(true),
    renew: vi.fn(), creationReadSkills: [{ name: "get_my_latest_task_creation_status", description: "status",
      parameters: { type: "object" }, execute }] });
  const result = await prepare([{ role: "user", content: "что с задачей?" }]);
  expect(result.answer).toBe("Запрос на создание задачи находится в очереди. Задача ещё не подтверждена как созданная.");
  expect(result.evidence).toEqual([expect.objectContaining({ skill: "get_my_latest_task_creation_status" })]);
  execute.mockResolvedValue({ state: "CREATED", issueKey: "RNDB2C-1" });
  await expect(result.revalidate()).rejects.toThrow("JIRA_CHANGED");
});
