import { createHash } from "node:crypto";

import { beforeEach, expect, it, vi } from "vitest";

import { sha256 } from "../../../packages/platform-contracts/src/index.ts";
import { renderDevMmAssignPreview } from "../../../packages/runtime-composition/src/mattermost/dev-mm-assign-draft-store.ts";
import {
  createDevMmAssignInvocationFence,
  revalidateDevMmAssignEffect,
} from "../../../packages/runtime-composition/src/mattermost/dev-mm-assign-effect-gate.ts";
import {
  devQaProjectId,
  devQaWorkspaceId,
} from "../../../packages/runtime-composition/src/pilot/dev-qa-config.ts";

const mocks = vi.hoisted(() => ({ authority: vi.fn(), config: vi.fn(), guard: vi.fn() }));
vi.mock(
  "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts",
  () => ({ currentDevMmPollAssignCommandAuthority: mocks.authority }),
);
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-assign-command.ts", () => ({
  assertDevMmAssignConfiguration: mocks.config,
}));
vi.mock("../../../packages/runtime-composition/src/onboarding/project-effect-guard.ts", () => ({
  TypeOrmProjectEffectGuard: class {
    assertEffectsAllowed = mocks.guard;
  },
}));

const principalId = "11111111-1111-4111-8111-111111111111",
  hash = `sha256:${"a".repeat(64)}` as const;
const bindingRef = { id: "22222222-2222-4222-8222-222222222222", version: 1, contentHash: hash };
const profileRef = { id: "33333333-3333-4333-8333-333333333333", version: 1, contentHash: hash };
const mappingRef = { id: "44444444-4444-4444-8444-444444444444", version: 1, contentHash: hash };
const draft = {
  issueKey: "RNDB2C-12",
  summary: "Task",
  previousAssignee: "old",
  nextPrincipalId: principalId,
  nextAssignee: "new",
};
const previewDigest = createHash("sha256").update(renderDevMmAssignPreview(draft)).digest("hex");
const actor = { kind: "HUMAN", principalId, issuer: "issuer", subject: "subject" };
const basis = {
  kind: "PROJECT",
  policyVersion: "1",
  membershipRef: { id: "membership", version: 1 },
  entitlementRefs: [{ id: "entitlement", version: 1 }],
  roleAssignmentRefs: [{ id: "role", version: 1 }],
  skillContext: "NOT_APPLICABLE",
};
const target = {
  workspaceId: devQaWorkspaceId,
  projectId: devQaProjectId,
  projectKey: "RNDB2C",
  issueKey: draft.issueKey,
};
const command = {
  id: "command",
  workspaceId: devQaWorkspaceId,
  projectId: devQaProjectId,
  actor,
  commandType: "mattermost.task.assign",
  capability: {
    key: "operational-work-item",
    exactContractVersion: "1.0.0",
    operation: "request.assign",
    logicalRole: "QA_REQUEST_AUTHORITY",
  },
  recoveryPolicy: "NONE_AMBIGUOUS",
  source: { mattermostAssignDraftId: "55555555-5555-4555-8555-555555555555" },
  status: "QUEUED",
  payload: draft,
  payloadHash: sha256(draft),
  target,
  targetHash: sha256(target),
  bindingRef,
  profileRef,
  expectedExternalState: { bindingRef, profileRef, mappingRef },
  dataClassificationKey: "INTERNAL",
};
const row = {
  author_mm_user_id: "a".repeat(26),
  issue_key: draft.issueKey,
  issue_summary: draft.summary,
  previous_assignee: draft.previousAssignee,
  next_principal_id: principalId,
  next_assignee: draft.nextAssignee,
  preview_digest: previewDigest,
};
const query = vi.fn(),
  manager = { query, queryRunner: { isTransactionActive: true } };
const source = {
  transaction: async (_isolation: string, work: (value: typeof manager) => Promise<unknown>) =>
    await work(manager),
};
const input = {
  source: source as never,
  env: { AWP_DEV_MM_JIRA_ASSIGN_ENABLED: "true" },
  command: command as never,
};
const proof = {
  channelId: "channel",
  rootId: "root",
  previewPostId: "preview",
  previewDigest,
  confirmationPostId: "confirmation",
};

beforeEach(() => {
  vi.clearAllMocks();
  query.mockResolvedValue([row]);
  mocks.authority.mockResolvedValue({
    state: "AUTHORIZED",
    principalId,
    actor,
    basis,
    classification: "INTERNAL",
  });
  mocks.config.mockResolvedValue(undefined);
  mocks.guard.mockResolvedValue(undefined);
});

it("reauthorizes the exact draft and pins before allowing dispatch", async () => {
  await expect(revalidateDevMmAssignEffect(input)).resolves.toMatchObject({
    authorizationBasis: basis,
  });
  expect(mocks.config).toHaveBeenCalledWith({ manager, bindingRef, profileRef, mappingRef });
  mocks.authority.mockResolvedValueOnce({ state: "DENIED" });
  await expect(revalidateDevMmAssignEffect(input)).rejects.toThrow("ACCESS_DENIED");
  query.mockResolvedValueOnce([{ ...row, next_assignee: "other" }]);
  await expect(revalidateDevMmAssignEffect(input)).rejects.toThrow("DRAFT_INVALID");
  mocks.guard.mockRejectedValueOnce(new Error("PROJECT_EFFECTS_SUSPENDED"));
  await expect(revalidateDevMmAssignEffect(input)).rejects.toThrow("PROJECT_EFFECTS_SUSPENDED");
});

it("claims only the still-verified proof in the command dispatch transaction", async () => {
  const gate = await revalidateDevMmAssignEffect(input);
  const fence = createDevMmAssignInvocationFence({
    env: input.env,
    command: command as never,
    gate,
    proof,
  });
  query
    .mockResolvedValueOnce([row])
    .mockResolvedValueOnce([[{ id: command.source.mattermostAssignDraftId }], 1]);
  await expect(fence(manager as never, command as never)).resolves.toBeUndefined();
  expect(query).toHaveBeenLastCalledWith(expect.stringContaining("state='DISPATCHING'"), [
    command.source.mattermostAssignDraftId,
    devQaWorkspaceId,
    devQaProjectId,
    principalId,
    proof.channelId,
    proof.rootId,
    proof.previewPostId,
    proof.previewDigest,
    proof.confirmationPostId,
  ]);
  query.mockResolvedValueOnce([row]).mockResolvedValueOnce([[], 0]);
  await expect(fence(manager as never, command as never)).rejects.toThrow("PROOF_CHANGED");
});

it("refuses to dispatch queued commands when assignment is disabled", async () => {
  await expect(revalidateDevMmAssignEffect({ ...input, env: {} })).rejects.toThrow(
    "DEV_MM_ASSIGN_EFFECT_DISABLED",
  );
  expect(query).not.toHaveBeenCalled();
});

it("rechecks the opt-in inside the atomic dispatch fence", async () => {
  const gate = await revalidateDevMmAssignEffect(input);
  const env = { AWP_DEV_MM_JIRA_ASSIGN_ENABLED: "true" };
  const fence = createDevMmAssignInvocationFence({ env, command: command as never, gate, proof });
  env.AWP_DEV_MM_JIRA_ASSIGN_ENABLED = "false";
  query.mockClear();
  await expect(fence(manager as never, command as never)).rejects.toThrow(
    "DEV_MM_ASSIGN_EFFECT_DISABLED",
  );
  expect(query).not.toHaveBeenCalled();
});
