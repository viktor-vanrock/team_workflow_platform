import { beforeEach, expect, it, vi } from "vitest";

import { sha256 } from "../../../packages/platform-contracts/src/index.ts";
import { createDevMmAssignWorkerSupport } from "../../../packages/runtime-composition/src/mattermost/dev-mm-assign-worker-support.ts";
import {
  devQaProjectId,
  devQaWorkspaceId,
} from "../../../packages/runtime-composition/src/pilot/dev-qa-config.ts";

const mocks = vi.hoisted(() => ({ revalidate: vi.fn(), runtime: vi.fn(), confirmation: vi.fn() }));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-assign-runtime.ts", () => ({
  createDevMmAssignRuntime: mocks.runtime,
}));
vi.mock(
  "../../../packages/runtime-composition/src/mattermost/dev-mm-assign-worker-confirmation.ts",
  () => ({
    createDevMmAssignWorkerConfirmation: () => mocks.confirmation,
  }),
);
const principalId = "11111111-1111-4111-8111-111111111111";
const authorId = "a".repeat(26);
const profileRef = { id: "profile", version: 1, contentHash: "hash" };
const mappingRef = { id: "mapping", version: 1, contentHash: "hash" };
const payload = {
  issueKey: "RNDB2C-12",
  summary: "Example",
  previousAssignee: null,
  nextPrincipalId: principalId,
  nextAssignee: "new",
};
const command = {
  workspaceId: devQaWorkspaceId,
  projectId: devQaProjectId,
  commandType: "mattermost.task.assign",
  status: "QUEUED",
  actor: { kind: "HUMAN", principalId },
  source: { mattermostAssignDraftId: "draft" },
  recoveryPolicy: "NONE_AMBIGUOUS",
  profileRef,
  expectedExternalState: { mappingRef },
  payload,
  payloadHash: sha256(payload),
};
const row = {
  author_mm_user_id: authorId,
  issue_key: payload.issueKey,
  issue_summary: payload.summary,
  previous_assignee: null,
  next_principal_id: principalId,
  next_assignee: "new",
};
const query = vi.fn();
const support = createDevMmAssignWorkerSupport({
  source: { query },
  env: {},
  deployment: {},
  connectionId: "connection",
  profileRef,
  mappingRef,
  endpoint: "https://tasks.sberdevices.ru",
  transport: vi.fn(),
  fetchPage: vi.fn(),
} as never);

beforeEach(() => {
  vi.clearAllMocks();
  query.mockResolvedValue([row]);
  mocks.runtime.mockReturnValue({ revalidate: mocks.revalidate });
  mocks.revalidate.mockResolvedValue(true);
});

it("revalidates the exact confirmed or dispatching snapshot with its own author", async () => {
  expect(await support.revalidateDraft(command as never, payload)).toBe(true);
  expect(query.mock.calls[0]![1]).toEqual([
    "draft",
    devQaWorkspaceId,
    devQaProjectId,
    principalId,
    "CONFIRMED",
  ]);
  expect(mocks.runtime).toHaveBeenCalledWith(expect.objectContaining({ authorId, principalId }));
  expect(
    await support.revalidateDraft({ ...command, status: "DISPATCHED" } as never, payload),
  ).toBe(true);
  expect(query.mock.calls[1]![1]).toEqual([
    "draft",
    devQaWorkspaceId,
    devQaProjectId,
    principalId,
    "DISPATCHING",
  ]);
});

it("fails closed when the immutable draft or command changes", async () => {
  query.mockResolvedValueOnce([{ ...row, next_assignee: "other" }]);
  expect(await support.revalidateDraft(command as never, payload)).toBe(false);
  expect(mocks.runtime).not.toHaveBeenCalled();
  await expect(
    support.revalidateDraft({ ...command, payloadHash: "wrong" } as never, payload),
  ).rejects.toThrow("DRAFT_INVALID");
  await expect(
    support.revalidateDraft(
      { ...command, expectedExternalState: { mappingRef: {} } } as never,
      payload,
    ),
  ).rejects.toThrow("DRAFT_INVALID");
});
