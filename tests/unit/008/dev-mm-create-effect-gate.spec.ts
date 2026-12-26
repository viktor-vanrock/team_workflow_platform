import { createHash } from "node:crypto";

import { beforeEach, expect, it, vi } from "vitest";

import { sha256 } from "../../../packages/platform-contracts/src/index.ts";
import { createDevMmCreateInvocationFence, revalidateDevMmCreateCommandEffect } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-effect-gate.ts";
import { renderDevMmCreatePreview } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-preview.ts";
import { devQaProjectId, devQaWorkspaceId } from "../../../packages/runtime-composition/src/pilot/dev-qa-config.ts";

const mocks = vi.hoisted(() => ({ authority: vi.fn(), config: vi.fn(), guard: vi.fn() }));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts", () => ({
  currentDevMmPollCreateCommandAuthority: mocks.authority,
}));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-create-command.ts", () => ({
  assertDevMmCreateCommandConfiguration: mocks.config,
}));
vi.mock("../../../packages/runtime-composition/src/onboarding/project-effect-guard.ts", () => ({
  TypeOrmProjectEffectGuard: class { assertEffectsAllowed = mocks.guard; },
}));

const principalId = "11111111-1111-4111-8111-111111111111";
const digest = `sha256:${"a".repeat(64)}` as const;
const bindingRef = { id: "22222222-2222-4222-8222-222222222222", version: 1, contentHash: digest };
const profileRef = { id: "33333333-3333-4333-8333-333333333333", version: 1, contentHash: digest };
const mappingRef = { id: "44444444-4444-4444-8444-444444444444", version: 1, contentHash: digest };
const draft = { projectKey: "TEST", fields: { summary: "title" } };
const previewDigest = createHash("sha256").update(renderDevMmCreatePreview(draft)).digest("hex");
const actor = { kind: "HUMAN", principalId, issuer: "issuer", subject: "subject" };
const basis = { kind: "PROJECT", policyVersion: "1", membershipRef: { id: "membership", version: 1 },
  entitlementRefs: [{ id: "entitlement", version: 1 }], roleAssignmentRefs: [{ id: "role", version: 1 }],
  skillContext: "NOT_APPLICABLE" };
const target = { workspaceId: devQaWorkspaceId, projectId: devQaProjectId, projectKey: "TEST" };
const command = { workspaceId: devQaWorkspaceId, projectId: devQaProjectId, actor, commandType: "mattermost.task.create",
  capability: { key: "operational-work-item", exactContractVersion: "1.0.0", operation: "request.create", logicalRole: "QA_REQUEST_AUTHORITY" },
  recoveryPolicy: "NONE_AMBIGUOUS", source: { mattermostCreateDraftId: "55555555-5555-4555-8555-555555555555" },
  status: "QUEUED", payload: draft, payloadHash: sha256(draft), target, targetHash: sha256(target),
  bindingRef, profileRef, expectedExternalState: { bindingRef, profileRef, mappingRef }, dataClassificationKey: "INTERNAL" };
const query = vi.fn();
const manager = { query, queryRunner: { isTransactionActive: true } };
const source = { transaction: async (_isolation: string, work: (value: typeof manager) => Promise<unknown>) => await work(manager) };
const input = { source: source as never, env: {}, command: command as never };

beforeEach(() => {
  vi.clearAllMocks();
  query.mockResolvedValue([{ author_mm_user_id: "a".repeat(26), draft, preview_digest: previewDigest }]);
  mocks.authority.mockResolvedValue({ state: "AUTHORIZED", principalId, actor, basis, classification: "INTERNAL" });
  mocks.config.mockResolvedValue({ projectKey: "TEST" });
  mocks.guard.mockResolvedValue({});
});

it("authorizes only the exact confirmed draft and current published pins", async () => {
  await expect(revalidateDevMmCreateCommandEffect(input)).resolves.toMatchObject({ authorizationBasis: basis });
  expect(mocks.config).toHaveBeenCalledWith({ manager, draft, bindingRef, profileRef, mappingRef });
  expect(mocks.guard).toHaveBeenCalledOnce();
});

it("fails closed on revoked rights, changed preview and suspended project", async () => {
  mocks.authority.mockResolvedValueOnce({ state: "DENIED" });
  await expect(revalidateDevMmCreateCommandEffect(input)).rejects.toThrow("ACCESS_DENIED");
  query.mockResolvedValueOnce([{ author_mm_user_id: "a".repeat(26), draft, preview_digest: "0".repeat(64) }]);
  await expect(revalidateDevMmCreateCommandEffect(input)).rejects.toThrow("DRAFT_INVALID");
  mocks.guard.mockRejectedValueOnce(new Error("PROJECT_EFFECTS_SUSPENDED"));
  await expect(revalidateDevMmCreateCommandEffect(input)).rejects.toThrow("PROJECT_EFFECTS_SUSPENDED");
});

it("rejects changed command payload or pinned binding before admission", async () => {
  await expect(revalidateDevMmCreateCommandEffect({ ...input, command: { ...command, payloadHash: digest } as never }))
    .rejects.toThrow("COMMAND_INVALID");
  await expect(revalidateDevMmCreateCommandEffect({ ...input, command: { ...command,
    bindingRef: { ...bindingRef, version: 2 } } as never })).rejects.toThrow("PINS_INVALID");
  expect(query).not.toHaveBeenCalled();
});

it("rechecks live authority in the invocation transaction and rejects a changed command", async () => {
  const gate = await revalidateDevMmCreateCommandEffect(input);
  const verifiedConfirmation = { channelId: "channel", previewPostId: "preview", previewDigest,
    confirmationPostId: "confirmation" };
  const fence = createDevMmCreateInvocationFence({ env: {}, command: command as never, gate, verifiedConfirmation });
  query.mockResolvedValueOnce([{ author_mm_user_id: "a".repeat(26), draft, preview_digest: previewDigest }])
    .mockResolvedValueOnce([[{ id: command.source.mattermostCreateDraftId }], 1]);
  await expect(fence(manager as never, command as never)).resolves.toBeUndefined();
  expect(query).toHaveBeenLastCalledWith(expect.stringContaining("state='DISPATCHING'"), [
    command.source.mattermostCreateDraftId, devQaWorkspaceId, devQaProjectId, principalId,
    verifiedConfirmation.channelId, verifiedConfirmation.previewPostId, previewDigest,
    verifiedConfirmation.confirmationPostId,
  ]);
  await expect(fence(manager as never, { ...command, payloadHash: digest } as never))
    .rejects.toThrow("COMMAND_CHANGED");
  mocks.authority.mockResolvedValueOnce({ state: "DENIED" });
  await expect(fence(manager as never, command as never)).rejects.toThrow("ACCESS_DENIED");
  mocks.authority.mockResolvedValueOnce({ state: "AUTHORIZED", principalId, actor,
    basis: { ...basis, policyVersion: "2" }, classification: "INTERNAL" });
  await expect(fence(manager as never, command as never)).rejects.toThrow("AUTHORITY_CHANGED");
});

it("refuses to dispatch when the verified confirmation no longer matches", async () => {
  const gate = await revalidateDevMmCreateCommandEffect(input);
  const fence = createDevMmCreateInvocationFence({ env: {}, command: command as never, gate,
    verifiedConfirmation: { channelId: "channel", previewPostId: "preview", previewDigest,
      confirmationPostId: "confirmation" } });
  query.mockResolvedValueOnce([{ author_mm_user_id: "a".repeat(26), draft, preview_digest: previewDigest }])
    .mockResolvedValueOnce([[], 0]);
  await expect(fence(manager as never, command as never)).rejects.toThrow("PROOF_CHANGED");
});
