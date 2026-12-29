import { expect, it, vi } from "vitest";

import { sha256 } from "../../../packages/platform-contracts/src/index.ts";
import { createDevMmCreateWorkerSupport } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-worker-support.ts";

const mocks = vi.hoisted(() => ({ revalidate: vi.fn() }));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-create-runtime.ts", () => ({
  createDevMmCreateRuntime: () => ({ revalidate: mocks.revalidate }),
}));

const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
const principalId = "11111111-1111-4111-8111-111111111111";
const draftId = "22222222-2222-4222-8222-222222222222";
const profileRef = { id: "profile", version: 1, contentHash: `sha256:${"a".repeat(64)}` as const };
const mappingRef = { id: "mapping", version: 1, contentHash: `sha256:${"b".repeat(64)}` as const };
const draft = { projectKey: "RNDB2C" };
const command = { workspaceId, projectId, commandType: "mattermost.task.create", status: "QUEUED",
  actor: { kind: "HUMAN", principalId }, source: { mattermostCreateDraftId: draftId },
  recoveryPolicy: "NONE_AMBIGUOUS", payload: draft, payloadHash: sha256(draft), profileRef,
  expectedExternalState: { mappingRef } };

it("revalidates the exact durable draft for both queued and dispatched commands", async () => {
  const query = vi.fn().mockResolvedValue([{ author_mm_user_id: "a".repeat(26), draft }]);
  mocks.revalidate.mockResolvedValue(true);
  const support = createDevMmCreateWorkerSupport({ source: { query }, profileRef, mappingRef } as never);
  expect(await support.revalidateDraft(command as never, draft)).toBe(true);
  expect(query).toHaveBeenCalledWith(expect.any(String), [draftId, workspaceId, projectId, principalId, "CONFIRMED"]);
  expect(await support.revalidateDraft({ ...command, status: "DISPATCHED" } as never, draft)).toBe(true);
  expect(query).toHaveBeenLastCalledWith(expect.any(String), [draftId, workspaceId, projectId, principalId, "DISPATCHING"]);
  query.mockResolvedValueOnce([{ author_mm_user_id: "a".repeat(26), draft: { projectKey: "OTHER" } }]);
  expect(await support.revalidateDraft(command as never, draft)).toBe(false);
});

it("rejects changed payloads and mismatched pinned configuration", async () => {
  const query = vi.fn();
  const support = createDevMmCreateWorkerSupport({ source: { query }, profileRef, mappingRef } as never);
  await expect(support.revalidateDraft(command as never, { projectKey: "OTHER" })).rejects.toThrow("DEV_MM_CREATE_WORKER_DRAFT_INVALID");
  await expect(support.revalidateDraft({ ...command, expectedExternalState: { mappingRef: profileRef } } as never, draft))
    .rejects.toThrow("DEV_MM_CREATE_WORKER_DRAFT_INVALID");
  expect(query).not.toHaveBeenCalled();
});
