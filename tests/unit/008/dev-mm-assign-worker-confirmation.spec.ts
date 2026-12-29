import { createHash } from "node:crypto";

import { beforeEach, expect, it, vi } from "vitest";

import { sha256 } from "../../../packages/platform-contracts/src/index.ts";
import {
  devMattermostBotUserId,
  devMattermostChannelId,
} from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { renderDevMmAssignPreview } from "../../../packages/runtime-composition/src/mattermost/dev-mm-assign-draft-store.ts";
import { createDevMmAssignWorkerConfirmation } from "../../../packages/runtime-composition/src/mattermost/dev-mm-assign-worker-confirmation.ts";
import {
  devQaProjectId,
  devQaWorkspaceId,
} from "../../../packages/runtime-composition/src/pilot/dev-qa-config.ts";

const authority = vi.hoisted(() => vi.fn());
vi.mock(
  "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts",
  () => ({
    currentDevMmPollAssignCommandAuthority: authority,
  }),
);

const principalId = "11111111-1111-4111-8111-111111111111";
const authorId = "a".repeat(26),
  rootId = "b".repeat(26),
  sourceId = "c".repeat(26),
  previewId = "d".repeat(26),
  confirmationId = "e".repeat(26),
  otherId = "f".repeat(26);
const payload = {
  issueKey: "RNDB2C-12",
  summary: "Example",
  previousAssignee: "old",
  nextPrincipalId: principalId,
  nextAssignee: "new",
};
const preview = renderDevMmAssignPreview(payload);
const previewDigest = createHash("sha256").update(preview).digest("hex");
const actor = { kind: "HUMAN", principalId };
const command = {
  workspaceId: devQaWorkspaceId,
  projectId: devQaProjectId,
  actor,
  commandType: "mattermost.task.assign",
  status: "QUEUED",
  recoveryPolicy: "NONE_AMBIGUOUS",
  source: { mattermostAssignDraftId: "draft" },
  payload,
  payloadHash: sha256(payload),
  dataClassificationKey: "INTERNAL",
};
const draft = {
  author_mm_user_id: authorId,
  channel_id: devMattermostChannelId,
  root_post_id: rootId,
  source_post_id: sourceId,
  preview_post_id: previewId,
  preview_digest: previewDigest,
  confirmation_post_id: confirmationId,
  issue_key: payload.issueKey,
  issue_summary: payload.summary,
  previous_assignee: payload.previousAssignee,
  next_principal_id: principalId,
  next_assignee: payload.nextAssignee,
};
const query = vi.fn();
const source = { transaction: async (work: (manager: object) => unknown) => await work({ query }) };
const post = (id: string, userId: string, message: string) => ({
  id,
  user_id: userId,
  channel_id: devMattermostChannelId,
  root_id: rootId,
  type: "",
  delete_at: 0,
  edit_at: 0,
  message,
});
let posts: ReturnType<typeof post>[];
const fetchPage = vi.fn(async () => ({
  order: posts.map((entry) => entry.id),
  posts: Object.fromEntries(posts.map((entry) => [entry.id, entry])),
}));
const verify = createDevMmAssignWorkerConfirmation({ source, env: {}, fetchPage } as never);

beforeEach(() => {
  vi.clearAllMocks();
  authority.mockResolvedValue({ state: "AUTHORIZED", actor, classification: "INTERNAL" });
  query.mockResolvedValue([draft]);
  posts = [
    post(confirmationId, authorId, "подтверждаю изменение исполнителя задачи"),
    post(otherId, otherId, "продолжаем обсуждение"),
    post(previewId, devMattermostBotUserId, preview),
    post(sourceId, authorId, "@awp-bot измени исполнителя RNDB2C-12 на new"),
  ];
});

it("accepts the initiator's unchanged confirmation despite another participant", async () => {
  expect(await verify(command as never)).toEqual({
    channelId: devMattermostChannelId,
    rootId,
    previewPostId: previewId,
    previewDigest,
    confirmationPostId: confirmationId,
  });
  expect(authority).toHaveBeenCalledTimes(2);
});

it("rejects another author, edited messages and revoked authorization", async () => {
  posts[0]!.user_id = otherId;
  expect(await verify(command as never)).toBeNull();
  posts[0]!.user_id = authorId;
  posts[0]!.edit_at = 1;
  expect(await verify(command as never)).toBeNull();
  posts[0]!.edit_at = 0;
  authority.mockResolvedValue({ state: "DENIED" });
  expect(await verify(command as never)).toBeNull();
});

it("rejects changed draft or access between checks", async () => {
  query
    .mockResolvedValueOnce([draft])
    .mockResolvedValueOnce([{ ...draft, next_assignee: "other" }]);
  expect(await verify(command as never)).toBeNull();
  await expect(verify({ ...command, payloadHash: "wrong" } as never)).rejects.toThrow(
    "CONFIRMATION_INVALID",
  );
});
