import { expect, it, vi } from "vitest";

import { prepareDevMmCreateDraft } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-prepare.ts";
import { revalidateDevMmCreateDraft } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-revalidate.ts";

const principalId = "11111111-1111-4111-8111-111111111111";
function fixture() {
  const target = { projectId: "123", projectKey: "TEST", issueTypeId: "456", requiredLabel: "awp",
    fixedFields: { customfield_123: { id: "2" } }, priorities: [{ id: "7", name: "Высокий" }] };
  return { target, dependencies: { authorize: vi.fn().mockResolvedValue(true), target: vi.fn().mockResolvedValue(target),
    resolveAssignee: vi.fn().mockResolvedValue({ state: "OK", assignee: { principalId, jiraLogin: "ivan" } }) } };
}

async function draft(dependencies: ReturnType<typeof fixture>["dependencies"]) {
  const prepared = await prepareDevMmCreateDraft({ ...dependencies, summary: "Название", description: "Описание",
    priorityId: "7", assigneeQuery: "Иван", findAssignees: async () => ({ state: "OK", candidates: [
      { principalId, displayName: "Иван", username: "ivan", jiraBound: true },
    ] }) });
  if (prepared.state !== "READY") throw new Error("fixture");
  return structuredClone(prepared.draft);
}

it("accepts only a draft matching the current target, metadata and binding", async () => {
  const { dependencies, target } = fixture();
  const saved = await draft(dependencies);
  expect(await revalidateDevMmCreateDraft(saved, dependencies)).toBe(true);
  dependencies.target.mockResolvedValueOnce({ ...target, requiredLabel: "other" });
  expect(await revalidateDevMmCreateDraft(saved, dependencies)).toBe(false);
  dependencies.target.mockResolvedValueOnce({ ...target, priorities: [{ id: "7", name: "Изменён" }] });
  expect(await revalidateDevMmCreateDraft(saved, dependencies)).toBe(false);
  dependencies.resolveAssignee.mockResolvedValueOnce({ state: "UNBOUND" });
  expect(await revalidateDevMmCreateDraft(saved, dependencies)).toBe(false);
  dependencies.resolveAssignee.mockResolvedValueOnce({ state: "OK", assignee: { principalId, jiraLogin: "other" } });
  expect(await revalidateDevMmCreateDraft(saved, dependencies)).toBe(false);
});

it("rejects extra fields, changed assignment and revoked permission", async () => {
  const { dependencies } = fixture();
  const saved = await draft(dependencies);
  expect(await revalidateDevMmCreateDraft({ ...saved, fields: { ...saved.fields, labels: ["other"] } }, dependencies)).toBe(false);
  expect(await revalidateDevMmCreateDraft({ ...saved, extra: "value" }, dependencies)).toBe(false);
  dependencies.authorize.mockResolvedValueOnce(false);
  await expect(revalidateDevMmCreateDraft(saved, dependencies)).rejects.toThrow("ACCESS_DENIED");
});

it("revalidates a draft without a priority and rejects an injected priority", async () => {
  const { dependencies } = fixture();
  const result = await prepareDevMmCreateDraft({ ...dependencies, summary: "Название", description: "Описание",
    priorityId: null, assigneeQuery: null, findAssignees: vi.fn() });
  if (result.state !== "READY") throw new Error("fixture");
  expect(await revalidateDevMmCreateDraft(result.draft, dependencies)).toBe(true);
  expect(await revalidateDevMmCreateDraft({ ...result.draft, fields: { ...result.draft.fields, priority: null } }, dependencies)).toBe(false);
});
