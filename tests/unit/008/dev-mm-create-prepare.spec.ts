import { expect, it, vi } from "vitest";

import { prepareDevMmCreateDraft } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-prepare.ts";

const principalId = "11111111-1111-4111-8111-111111111111";
const candidate = { principalId, displayName: "Иван", username: "ivan", jiraBound: true };
function fixture() {
  return { summary: "Название", description: "Описание", priorityId: "7", assigneeQuery: "Иван" as string | null,
    authorize: vi.fn().mockResolvedValue(true),
    target: vi.fn().mockResolvedValue({ projectId: "123", projectKey: "TEST", issueTypeId: "456", requiredLabel: "awp",
      fixedFields: { customfield_123: { id: "2" } }, priorities: [{ id: "7", name: "Высокий" }] }),
    findAssignees: vi.fn().mockResolvedValue({ state: "OK", candidates: [candidate] }),
    resolveAssignee: vi.fn().mockResolvedValue({ state: "OK", assignee: { principalId, jiraLogin: "ivan" } }) };
}

it("prepares configured fields using live priority and verified assignee", async () => {
  const input = fixture();
  const result = await prepareDevMmCreateDraft(input);
  expect(result).toMatchObject({ state: "READY", draft: { projectKey: "TEST", priorityName: "Высокий",
    assigneeName: "Иван", assigneeState: "SELECTED", fields: { summary: "Название", description: "Описание",
      labels: ["awp"], priority: { id: "7" }, assignee: { name: "ivan" }, customfield_123: { id: "2" } } } });
  expect(input.resolveAssignee).toHaveBeenCalledExactlyOnceWith(principalId);
});

it("distinguishes a missing person from an unbound or ambiguous person", async () => {
  const input = fixture();
  input.findAssignees.mockResolvedValueOnce({ state: "OK", candidates: [] });
  expect(await prepareDevMmCreateDraft(input)).toMatchObject({ state: "READY", draft: { assigneeState: "NOT_FOUND",
    fields: { assignee: null } } });
  input.resolveAssignee.mockResolvedValueOnce({ state: "UNBOUND" });
  expect(await prepareDevMmCreateDraft(input)).toMatchObject({ state: "ASSIGNEE_UNBOUND" });
  input.findAssignees.mockResolvedValueOnce({ state: "OK", candidates: [candidate, candidate] });
  expect(await prepareDevMmCreateDraft(input)).toMatchObject({ state: "AMBIGUOUS" });
});

it("stops if permission is revoked or the selected priority is not current", async () => {
  const input = fixture();
  input.authorize.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await expect(prepareDevMmCreateDraft(input)).rejects.toThrow("ACCESS_DENIED");
  expect(input.findAssignees).not.toHaveBeenCalled();
  input.authorize.mockResolvedValue(true);
  await expect(prepareDevMmCreateDraft({ ...input, priorityId: "unknown" })).rejects.toThrow("FIELDS_INVALID");
});
