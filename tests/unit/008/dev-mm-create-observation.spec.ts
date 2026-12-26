import { expect, it } from "vitest";

import { verifyDevMmCreatedIssue } from "../../../packages/runtime-composition/src/jira/dev-mm-create-observation.ts";

it("requires authoritative matching project, fields, assignee, priority and label", () => {
  const fields = { project: { id: "1" }, issuetype: { id: "2" }, priority: { id: "3" },
    summary: "Задача", description: "Описание", assignee: { name: "user" }, labels: ["awp"],
    customfield_42: { id: "4" } };
  const draft = { projectKey: "TEST", fields };
  const issue = { key: "TEST-7", fields: { ...fields, project: { id: "1", key: "TEST" },
    priority: { id: "3", name: "High" }, assignee: { name: "user", displayName: "User" },
    labels: ["awp", "marker"], customfield_42: { id: "4", value: "x" } } };
  const verify = (value: unknown) => verifyDevMmCreatedIssue({ draft, issueKey: "TEST-7", issue: value });
  expect(verify(issue)).toBe(true);
  for (const change of [{ priority: { id: "9" } }, { assignee: null }, { labels: [] },
    { summary: "other" }, { project: { id: "1", key: "OTHER" } }, { customfield_42: { id: "9" } }])
    expect(verify({ ...issue, fields: { ...issue.fields, ...change } })).toBe(false);
  expect(verify({ ...issue, key: "OTHER-7" })).toBe(false);
  expect(verifyDevMmCreatedIssue({ draft: { ...draft, fields: { ...fields, assignee: null } },
    issueKey: "TEST-7", issue: { ...issue, fields: { ...issue.fields, assignee: null } } })).toBe(true);
});

it("accepts Jira's assigned priority when the draft did not specify one", () => {
  const fields = { project: { id: "1" }, issuetype: { id: "2" }, summary: "Задача",
    description: "Описание", assignee: null, labels: ["awp"] };
  const draft = { projectKey: "TEST", fields };
  const issue = { key: "TEST-7", fields: { ...fields, project: { id: "1", key: "TEST" }, priority: { id: "3" } } };
  expect(verifyDevMmCreatedIssue({ draft, issueKey: "TEST-7", issue })).toBe(true);
  expect(verifyDevMmCreatedIssue({ draft: { ...draft, fields: { ...fields, priority: null } }, issueKey: "TEST-7", issue })).toBe(false);
});
