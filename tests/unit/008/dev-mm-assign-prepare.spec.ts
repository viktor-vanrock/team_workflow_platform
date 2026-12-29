import { expect, it, vi } from "vitest";

import { prepareDevMmAssignDraft, revalidateDevMmAssignDraft } from "../../../packages/runtime-composition/src/mattermost/dev-mm-assign-prepare.ts";

const principalId = "11111111-1111-4111-8111-111111111111";
function fixture() {
  const issue = { issueKey: "RNDB2C-12", summary: "Example", assignee: "old" };
  const readIssue = vi.fn().mockResolvedValue(issue);
  const authorize = vi.fn().mockResolvedValue(true);
  const resolveAssignee = vi.fn().mockResolvedValue({ state: "OK", assignee: { principalId, jiraLogin: "new" } });
  const findAssignees = vi.fn().mockResolvedValue({ state: "OK", candidates: [{ principalId, displayName: "Новый",
    username: "new", jiraBound: false }] });
  return { issue, readIssue, authorize, resolveAssignee, findAssignees,
    input: { issueKey: issue.issueKey, assigneeQuery: "Новый", readIssue, authorize, resolveAssignee, findAssignees } };
}

it("prepares the exact issue and new login only after rechecking both", async () => {
  const { input, readIssue, resolveAssignee } = fixture();
  const prepared = await prepareDevMmAssignDraft(input);
  expect(prepared).toEqual({ state: "READY", snapshot: { issueKey: "RNDB2C-12", summary: "Example",
    previousAssignee: "old", nextPrincipalId: principalId, nextAssignee: "new" } });
  expect(readIssue).toHaveBeenCalledTimes(2);
  expect(resolveAssignee).toHaveBeenCalledTimes(2);
});

it("rejects out-of-scope, ambiguous, unchanged and stale assignments", async () => {
  const missing = fixture(); missing.readIssue.mockResolvedValue(null);
  await expect(prepareDevMmAssignDraft(missing.input)).resolves.toEqual({ state: "ISSUE_NOT_FOUND" });
  const multiple = fixture(); multiple.findAssignees.mockResolvedValue({ state: "TOO_MANY" });
  await expect(prepareDevMmAssignDraft(multiple.input)).resolves.toEqual({ state: "AMBIGUOUS" });
  const unchanged = fixture(); unchanged.resolveAssignee.mockResolvedValue({ state: "OK", assignee: { principalId, jiraLogin: "old" } });
  await expect(prepareDevMmAssignDraft(unchanged.input)).resolves.toEqual({ state: "ALREADY_ASSIGNED" });
  const changed = fixture(); changed.readIssue.mockResolvedValueOnce(changed.issue).mockResolvedValueOnce({ ...changed.issue, assignee: "other" });
  await expect(prepareDevMmAssignDraft(changed.input)).resolves.toEqual({ state: "CHANGED" });
  await expect(prepareDevMmAssignDraft({ ...changed.input, issueKey: "OTHER-1" })).rejects.toThrow("DEV_MM_ASSIGN_INPUT_INVALID");
});

it("rechecks authorization and exact assignee before an effect", async () => {
  const state = fixture();
  const snapshot = { issueKey: "RNDB2C-12", summary: "Example", previousAssignee: "old", nextPrincipalId: principalId, nextAssignee: "new" };
  state.resolveAssignee.mockResolvedValue({ state: "OK", assignee: { principalId, jiraLogin: "changed" } });
  await expect(revalidateDevMmAssignDraft(snapshot, state.input)).resolves.toBe(false);
  state.authorize.mockResolvedValue(false);
  await expect(revalidateDevMmAssignDraft(snapshot, state.input)).rejects.toThrow("DEV_MM_ASSIGN_ACCESS_DENIED");
});
