import { expect, it, vi } from "vitest";

import type { DevMmAgentModel } from "../../../packages/runtime-composition/src/hermes/dev-mm-agent.ts";
import { createDevMmPreparedAgentBridge } from "../../../packages/runtime-composition/src/mattermost/dev-mm-agent-bridge.ts";
import { createDevMmCreateProposalSkill } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-proposal-skill.ts";

function fixture() {
  const dependencies = { authorize: vi.fn().mockResolvedValue(true),
    target: vi.fn().mockResolvedValue({ projectId: "123", projectKey: "TEST", issueTypeId: "456", requiredLabel: "awp",
      fixedFields: {}, priorities: [{ id: "7", name: "Высокий" }] }),
    findAssignees: vi.fn().mockResolvedValue({ state: "OK", candidates: [] }), resolveAssignee: vi.fn() };
  const proposal = createDevMmCreateProposalSkill(dependencies);
  return { dependencies, proposal };
}

const args = { summary: "Название", description: "Описание", assigneeQuery: "Иван" };

it("prepares a proposal without creating or disclosing draft contents in the tool result", async () => {
  const { proposal } = fixture();
  await expect(proposal.skill.execute(args)).resolves.toEqual({ state: "PREVIEW_REQUIRED", assigneeState: "NOT_FOUND" });
  expect(proposal.proposal()).toMatchObject({ fields: { summary: "Название", assignee: null, labels: ["awp"] } });
  expect((proposal.proposal()!.fields as Record<string, unknown>).priority).toBeUndefined();
  await expect(proposal.skill.execute(args)).rejects.toThrow("ALREADY_PREPARED");
  expect(await proposal.revalidate()).toBe(true);
});

it("does not let the model select Jira project or submit incomplete arguments", async () => {
  const { proposal, dependencies } = fixture();
  await expect(proposal.skill.execute({ ...args, project: "OTHER" })).rejects.toThrow("SKILL_INPUT_INVALID");
  await expect(proposal.skill.execute({ ...args, priorityId: "7" })).rejects.toThrow("SKILL_INPUT_INVALID");
  await expect(proposal.skill.execute({ ...args, assigneeQuery: undefined })).rejects.toThrow("SKILL_INPUT_INVALID");
  expect(dependencies.target).not.toHaveBeenCalled();
});

it("runs proposal once while evidence revalidation only repeats read skills", async () => {
  const { proposal, dependencies } = fixture();
  const model = vi.fn<DevMmAgentModel>()
    .mockResolvedValueOnce({ toolCalls: [{ id: "one", name: "prepare_task_creation", arguments: args }] })
    .mockResolvedValueOnce({ answer: "Проверьте черновик" });
  const run = createDevMmPreparedAgentBridge({ model, search: vi.fn(), authorize: vi.fn().mockResolvedValue(true),
    renew: vi.fn(), creationProposal: proposal });
  const result = await run([{ role: "user", content: "создай задачу" }]);
  expect(result.proposal).toMatchObject({ fields: { summary: "Название" } });
  expect(result.evidence).toEqual([]);
  await result.revalidate();
  expect(dependencies.findAssignees).toHaveBeenCalledTimes(1);
});
