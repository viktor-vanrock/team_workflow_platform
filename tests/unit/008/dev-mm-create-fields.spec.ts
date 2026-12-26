import { expect, it } from "vitest";

import { prepareDevMmJiraCreateFields } from "../../../packages/runtime-composition/src/jira/dev-mm-create-fields.ts";

function fixture() {
  return {
    target: { projectId: "123", issueTypeId: "456", requiredLabel: "awp" },
    priorities: [{ id: "7", name: "Важный" }],
    summary: "  Название  ",
    description: "  Описание  ",
    priorityId: "7",
    assignee: { principalId: "11111111-1111-4111-8111-111111111111", jiraLogin: "ivan" },
  };
}

it("uses the configured target and a priority from Jira metadata", () => {
  expect(prepareDevMmJiraCreateFields(fixture())).toEqual({
    project: { id: "123" }, issuetype: { id: "456" }, summary: "Название", description: "Описание",
    priority: { id: "7" }, assignee: { name: "ivan" }, labels: ["awp"],
  });
});

it("explicitly leaves the task unassigned instead of selecting Jira's default", () => {
  expect(prepareDevMmJiraCreateFields({ ...fixture(), assignee: null }).assignee).toBeNull();
});

it("includes configured Jira custom fields without allowing them to replace task fields", () => {
  const fixedFields = { customfield_123: { id: "42" } };
  const fields = prepareDevMmJiraCreateFields({ ...fixture(), fixedFields });
  expect(fields.customfield_123).toEqual({ id: "42" });
  fixedFields.customfield_123.id = "changed";
  expect(fields.customfield_123).toEqual({ id: "42" });
  expect(() => prepareDevMmJiraCreateFields({ ...fixture(), fixedFields: { labels: ["other"] } }))
    .toThrow("DEV_MM_JIRA_CREATE_FIELDS_INVALID");
});

it("rejects absent, unknown or ambiguous priorities", () => {
  for (const priorities of [[], [{ id: "8", name: "Другой" }], [{ id: "7", name: "Один" }, { id: "7", name: "Два" }]]) {
    expect(() => prepareDevMmJiraCreateFields({ ...fixture(), priorities })).toThrow("DEV_MM_JIRA_CREATE_FIELDS_INVALID");
  }
});

it("rejects empty text, invalid configuration and invalid assignee identity", () => {
  const base = fixture();
  for (const value of [
    { ...base, summary: " " },
    { ...base, description: " " },
    { ...base, target: { ...base.target, requiredLabel: "" } },
    { ...base, target: { ...base.target, projectId: undefined as never } },
    { ...base, priorities: [{ id: undefined as never, name: "Приоритет" }] },
    { ...base, assignee: { ...base.assignee, principalId: "not-an-awp-id" } },
    { ...base, assignee: { ...base.assignee, jiraLogin: "bad\nlogin" } },
  ]) expect(() => prepareDevMmJiraCreateFields(value)).toThrow("DEV_MM_JIRA_CREATE_FIELDS_INVALID");
});
