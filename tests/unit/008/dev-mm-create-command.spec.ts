import { beforeEach, expect, it, vi } from "vitest";

import { CommandGateway } from "../../../packages/platform-core/src/index.ts";

import { integrationConfigurationHash } from "../../../packages/runtime-composition/src/onboarding/configuration-hash.ts";
import { enqueueDevMmCreateCommand } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-command.ts";

const mocks = vi.hoisted(() => ({ authority: vi.fn(), target: vi.fn() }));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts", () => ({
  currentDevMmPollCreateCommandAuthority: mocks.authority,
}));
vi.mock("../../../packages/runtime-composition/src/jira/dev-mm-create-published-target.ts", () => ({
  loadDevMmCreatePublishedTarget: mocks.target,
}));

const principalId = "11111111-1111-4111-8111-111111111111";
const draftId = "22222222-2222-4222-8222-222222222222";
const hash = `sha256:${"a".repeat(64)}` as const;
const profileRef = { id: "33333333-3333-4333-8333-333333333333", version: 1, contentHash: hash };
const mappingRef = { id: "44444444-4444-4444-8444-444444444444", version: 1, contentHash: hash };
const binding = { entries: [{ capabilityKey: "operational-work-item", exactContractVersion: "1.0.0",
  logicalRole: "QA_REQUEST_AUTHORITY", profileRef }] };
const bindingRef = { id: "55555555-5555-4555-8555-555555555555", version: 1,
  contentHash: integrationConfigurationHash("project_integration_binding", binding) as `sha256:${string}` };
const draft = { projectKey: "TEST", fields: { project: { id: "1" }, issuetype: { id: "2" },
  summary: "title", description: "description", priority: { id: "3" }, assignee: null, labels: ["awp"],
  customfield_1: { id: "4" } } };
const query = vi.fn();
const source = {};
const manager = { query, connection: source, queryRunner: { isTransactionActive: true } };
const admission = { persist: vi.fn(), assertReplay: vi.fn() };
const input = { source: source as never, manager: manager as never, env: {}, authorId: "a".repeat(26), principalId,
  draftId, draft, bindingRef, profileRef, mappingRef, admission };

beforeEach(() => {
  vi.restoreAllMocks();
  admission.persist.mockReset().mockResolvedValue(undefined);
  admission.assertReplay.mockReset().mockResolvedValue(undefined);
  query.mockReset();
  query.mockImplementation(async (sql: string) => sql.includes("dev_mm_create_drafts") ? [{ draft }] : [{ content: binding }]);
  mocks.authority.mockReset().mockResolvedValue({ state: "AUTHORIZED", principalId,
    actor: { kind: "HUMAN", principalId, issuer: "issuer", subject: "subject" }, classification: "INTERNAL",
    basis: { kind: "PROJECT", policyVersion: "1", membershipRef: { id: "membership", version: 1 },
      entitlementRefs: [], roleAssignmentRefs: [], skillContext: "NOT_APPLICABLE" } });
  mocks.target.mockReset().mockResolvedValue({ projectId: "1", projectKey: "TEST", issueTypeId: "2",
    requiredLabel: "awp", fixedFields: { customfield_1: { id: "4" } } });
});

it("submits the confirmed immutable draft with its current authority and exact pins", async () => {
  const submit = vi.spyOn(CommandGateway.prototype, "submit").mockResolvedValue({ command: {} as never, replayed: false });
  await enqueueDevMmCreateCommand(input);
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({ actor: expect.objectContaining({ principalId }) }),
    expect.objectContaining({ payload: draft, source: { mattermostCreateDraftId: draftId },
      expectedExternalState: { bindingRef, profileRef, mappingRef }, recoveryPolicy: "NONE_AMBIGUOUS" }));
  expect(mocks.target).toHaveBeenCalledWith(expect.objectContaining({ source: manager, lock: true }));
  expect(admission.persist).toHaveBeenCalledExactlyOnceWith(manager, {});
  expect(admission.assertReplay).not.toHaveBeenCalled();
});

it("requires pilot admission in the same transaction and rechecks replayed commands", async () => {
  const command = { id: "command" };
  vi.spyOn(CommandGateway.prototype, "submit").mockResolvedValueOnce({ command: command as never, replayed: true })
    .mockResolvedValueOnce({ command: command as never, replayed: false });
  await enqueueDevMmCreateCommand(input);
  expect(admission.assertReplay).toHaveBeenCalledExactlyOnceWith(manager, command);
  admission.persist.mockRejectedValueOnce(new Error("PILOT_EFFECT_FENCED"));
  await expect(enqueueDevMmCreateCommand(input)).rejects.toThrow("PILOT_EFFECT_FENCED");
  await expect(enqueueDevMmCreateCommand({ ...input, admission: undefined as never })).rejects.toThrow("INPUT_INVALID");
});

it("denies revoked rights, changed drafts, changed scope and unauthorized fields before enqueue", async () => {
  const submit = vi.spyOn(CommandGateway.prototype, "submit");
  mocks.authority.mockResolvedValueOnce({ state: "DENIED" });
  await expect(enqueueDevMmCreateCommand(input)).rejects.toThrow("ACCESS_DENIED");
  query.mockResolvedValueOnce([{ draft: { ...draft, projectKey: "OTHER" } }]);
  await expect(enqueueDevMmCreateCommand(input)).rejects.toThrow("DRAFT_MISMATCH");
  mocks.target.mockResolvedValueOnce({ projectId: "1", projectKey: "TEST", issueTypeId: "2",
    requiredLabel: "other", fixedFields: { customfield_1: { id: "4" } } });
  await expect(enqueueDevMmCreateCommand(input)).rejects.toThrow("DRAFT_MISMATCH");
  const altered = { ...draft, fields: { ...draft.fields, reporter: { name: "other" } } };
  query.mockResolvedValueOnce([{ draft: altered }]);
  await expect(enqueueDevMmCreateCommand({ ...input, draft: altered })).rejects.toThrow("DRAFT_MISMATCH");
  expect(submit).not.toHaveBeenCalled();
});

it("rejects an inactive transaction and a changed published binding", async () => {
  const submit = vi.spyOn(CommandGateway.prototype, "submit");
  await expect(enqueueDevMmCreateCommand({ ...input, manager: { ...manager,
    queryRunner: { isTransactionActive: false } } as never })).rejects.toThrow("INPUT_INVALID");
  query.mockResolvedValueOnce([{ draft }]).mockResolvedValueOnce([{ content: { entries: [] } }]);
  await expect(enqueueDevMmCreateCommand(input)).rejects.toThrow("BINDING_INVALID");
  expect(submit).not.toHaveBeenCalled();
});
