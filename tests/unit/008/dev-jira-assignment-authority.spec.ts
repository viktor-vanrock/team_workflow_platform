import { expect, it } from "vitest";

import { sha256 } from "../../../packages/platform-contracts/src/index.ts";
import { isAuthorizedDevJiraAssignment } from "../../../packages/runtime-composition/src/pilot/dev-jira-assignment-authority.ts";

const now = new Date("2026-12-29T12:00:00Z");
const snapshot = {
  issueKey: "RNDB2C-12",
  summary: "Task",
  previousAssignee: "old",
  nextPrincipalId: "11111111-1111-4111-8111-111111111111",
  nextAssignee: "new",
};
const target = {
  workspaceId: "workspace",
  projectId: "project",
  projectKey: "RNDB2C",
  issueKey: snapshot.issueKey,
};
const command = {
  workspaceId: "workspace",
  projectId: "project",
  commandType: "mattermost.task.assign",
  capability: {
    key: "operational-work-item",
    exactContractVersion: "1.0.0",
    operation: "request.assign",
    logicalRole: "QA_REQUEST_AUTHORITY",
  },
  actor: { kind: "HUMAN" },
  status: "DISPATCHED",
  outboxStatus: "ACKNOWLEDGED",
  effectAuthorizationStatus: "NOT_REQUIRED",
  effectInvocationStartedAt: new Date(now.getTime() - 1),
  effectGateDecision: "ALLOWED",
  effectGateEvaluatedAt: new Date(now.getTime() - 1),
  effectAuthorizationBasis: {},
  effectAuthorizationBasisHash: "basis",
  recoveryPolicy: "NONE_AMBIGUOUS",
  source: { mattermostAssignDraftId: "draft" },
  executionLeaseExpiresAt: new Date(now.getTime() + 1000),
  payload: snapshot,
  payloadHash: sha256(snapshot),
  target,
  targetHash: sha256(target),
};
const input = {
  command,
  now,
  url: new URL("https://tasks.sberdevices.ru/rest/api/2/issue/RNDB2C-12/assignee"),
  body: { name: "new" },
};

it("accepts only the exact active dispatched assignment", () => {
  expect(isAuthorizedDevJiraAssignment(input as never)).toBe(true);
  expect(isAuthorizedDevJiraAssignment({ ...input, body: { name: "other" } } as never)).toBe(false);
  expect(
    isAuthorizedDevJiraAssignment({ ...input, body: { name: "new", other: true } } as never),
  ).toBe(false);
  expect(
    isAuthorizedDevJiraAssignment({
      ...input,
      url: new URL("https://tasks.sberdevices.ru/rest/api/2/issue/RNDB2C-13/assignee"),
    } as never),
  ).toBe(false);
  expect(
    isAuthorizedDevJiraAssignment({ ...input, url: new URL(`${input.url.href}?other=1`) } as never),
  ).toBe(false);
});

it("rejects expired, wrong-source, non-assignment and tampered commands", () => {
  for (const change of [
    { executionLeaseExpiresAt: now },
    { status: "QUEUED" },
    { commandType: "mattermost.task.create" },
    { source: { mattermostCreateDraftId: "draft" } },
    { payloadHash: "wrong" },
    { targetHash: "wrong" },
    { effectGateDecision: "DENIED" },
  ])
    expect(
      isAuthorizedDevJiraAssignment({ ...input, command: { ...command, ...change } } as never),
    ).toBe(false);
});
