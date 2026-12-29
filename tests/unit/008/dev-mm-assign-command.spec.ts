import { beforeEach, expect, it, vi } from "vitest";

import { CommandGateway } from "../../../packages/platform-core/src/index.ts";
import { enqueueDevMmAssignCommand } from "../../../packages/runtime-composition/src/mattermost/dev-mm-assign-command.ts";
import { integrationConfigurationHash } from "../../../packages/runtime-composition/src/onboarding/configuration-hash.ts";

const mocks = vi.hoisted(() => ({ authority: vi.fn(), target: vi.fn() }));
vi.mock(
  "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts",
  () => ({
    currentDevMmPollAssignCommandAuthority: mocks.authority,
  }),
);
vi.mock("../../../packages/runtime-composition/src/jira/dev-mm-create-published-target.ts", () => ({
  loadDevMmCreatePublishedTarget: mocks.target,
}));
const principalId = "11111111-1111-4111-8111-111111111111",
  draftId = "22222222-2222-4222-8222-222222222222";
const hash = `sha256:${"a".repeat(64)}` as const;
const profileRef = { id: "0f8d6676-95bd-4fc2-bda8-bf6d9f149106", version: 1, contentHash: hash };
const mappingRef = { id: "0f8d6676-95bd-4fc2-bda8-bf6d9f149105", version: 1, contentHash: hash };
const binding = {
  entries: [
    {
      capabilityKey: "operational-work-item",
      exactContractVersion: "1.0.0",
      logicalRole: "QA_REQUEST_AUTHORITY",
      profileRef,
    },
  ],
};
const bindingRef = {
  id: "0f8d6676-95bd-4fc2-bda8-bf6d9f149107",
  version: 1,
  contentHash: integrationConfigurationHash(
    "project_integration_binding",
    binding,
  ) as `sha256:${string}`,
};
const snapshot = {
  issueKey: "RNDB2C-12",
  summary: "Task",
  previousAssignee: "old",
  nextPrincipalId: principalId,
  nextAssignee: "ivan",
};
const row = {
  issue_key: "RNDB2C-12",
  issue_summary: "Task",
  previous_assignee: "old",
  next_principal_id: principalId,
  next_assignee: "ivan",
};
const query = vi.fn(),
  source = {},
  manager = { query, dataSource: source, queryRunner: { isTransactionActive: true } };
const admission = { persist: vi.fn(), assertReplay: vi.fn() };
const input = {
  source: source as never,
  manager: manager as never,
  env: { AWP_DEV_MM_JIRA_ASSIGN_ENABLED: "true" },
  authorId: "a".repeat(26),
  principalId,
  draftId,
  snapshot,
  bindingRef,
  profileRef,
  mappingRef,
  admission,
};

beforeEach(() => {
  vi.restoreAllMocks();
  admission.persist.mockReset().mockResolvedValue(undefined);
  admission.assertReplay.mockReset().mockResolvedValue(undefined);
  query
    .mockReset()
    .mockImplementation(async (sql: string) =>
      sql.includes("dev_mm_assign_drafts") ? [row] : [{ content: binding }],
    );
  mocks.authority.mockReset().mockResolvedValue({
    state: "AUTHORIZED",
    principalId,
    actor: { kind: "HUMAN", principalId, issuer: "issuer", subject: "subject" },
    classification: "INTERNAL",
    basis: {
      kind: "PROJECT",
      policyVersion: "1",
      membershipRef: { id: "membership", version: 1 },
      entitlementRefs: [],
      roleAssignmentRefs: [],
      skillContext: "NOT_APPLICABLE",
    },
  });
  mocks.target.mockReset().mockResolvedValue({ projectKey: "RNDB2C", requiredLabel: "awp" });
});

it("admits the exact confirmed draft with immutable source, scope and pins", async () => {
  const submit = vi
    .spyOn(CommandGateway.prototype, "submit")
    .mockResolvedValue({ command: {} as never, replayed: false });
  await enqueueDevMmAssignCommand(input);
  expect(submit).toHaveBeenCalledWith(
    expect.objectContaining({ actor: expect.objectContaining({ principalId }) }),
    expect.objectContaining({
      payload: snapshot,
      source: { mattermostAssignDraftId: draftId },
      expectedExternalState: { bindingRef, profileRef, mappingRef },
      recoveryPolicy: "NONE_AMBIGUOUS",
    }),
  );
  expect(admission.persist).toHaveBeenCalledExactlyOnceWith(manager, {});
});

it("fails closed on revoked access, changed state, scope or pilot rejection", async () => {
  const submit = vi.spyOn(CommandGateway.prototype, "submit");
  mocks.authority.mockResolvedValueOnce({ state: "DENIED" });
  await expect(enqueueDevMmAssignCommand(input)).rejects.toThrow("ACCESS_DENIED");
  query.mockResolvedValueOnce([{ ...row, next_assignee: "other" }]);
  await expect(enqueueDevMmAssignCommand(input)).rejects.toThrow("DRAFT_MISMATCH");
  mocks.target.mockResolvedValueOnce({ projectKey: "OTHER", requiredLabel: "awp" });
  await expect(enqueueDevMmAssignCommand(input)).rejects.toThrow("CONFIGURATION_INVALID");
  expect(submit).not.toHaveBeenCalled();
  submit.mockResolvedValueOnce({ command: {} as never, replayed: false });
  admission.persist.mockRejectedValueOnce(new Error("PILOT_EFFECT_FENCED"));
  await expect(enqueueDevMmAssignCommand(input)).rejects.toThrow("PILOT_EFFECT_FENCED");
});

it("rejects enqueue when assignment is disabled", async () => {
  await expect(enqueueDevMmAssignCommand({ ...input, env: {} })).rejects.toThrow(
    "DEV_MM_ASSIGN_COMMAND_INPUT_INVALID",
  );
  expect(query).not.toHaveBeenCalled();
});
