import { createHash } from "node:crypto";

import { beforeEach, expect, it, vi } from "vitest";

import { sha256 } from "../../../packages/platform-contracts/src/index.ts";
import { devMattermostBotUserId, devMattermostChannelId } from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { createDevMmCreateWorkerConfirmation } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-worker-confirmation.ts";

const authority = vi.hoisted(() => vi.fn());
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts", () => ({
  currentDevMmPollCreateAuthority: authority,
}));

const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
const principalId = "11111111-1111-4111-8111-111111111111";
const draftId = "22222222-2222-4222-8222-222222222222";
const authorId = "a".repeat(26), channelId = "b".repeat(26), previewPostId = "c".repeat(26), confirmationPostId = "d".repeat(26);
const preview = "Подтвердите создание задачи";
const previewDigest = createHash("sha256").update(preview).digest("hex");
const payload = { projectKey: "RNDB2C" };
const command = { workspaceId, projectId, commandType: "mattermost.task.create", status: "QUEUED",
  actor: { kind: "HUMAN", principalId }, source: { mattermostCreateDraftId: draftId },
  recoveryPolicy: "NONE_AMBIGUOUS", payload, payloadHash: sha256(payload) };
const query = vi.fn();
const source = { transaction: async (work: (manager: object) => unknown) => await work({ query }) };
const close = vi.fn();
const post = (id: string, userId: string, message: string, edit_at = 0) => ({ id, user_id: userId,
  channel_id: channelId, type: "", message, root_id: "", delete_at: 0, edit_at });
let posts = [post(confirmationPostId, authorId, "создавай"), post(previewPostId, devMattermostBotUserId, preview)];
const page = vi.fn(async () => ({ order: posts.map((item) => item.id), posts: Object.fromEntries(posts.map((item) => [item.id, item])) }));
const open = vi.fn(async () => ({ page, close }));
const model = vi.fn(async () => ({ toolCalls: [{ id: "call", name: "confirm_task_creation_intent", arguments: {} }] }));
const verify = createDevMmCreateWorkerConfirmation({ source, env: {}, model, open } as never);

beforeEach(() => {
  vi.clearAllMocks();
  authority.mockResolvedValue({ state: "ALLOWED", principalId });
  query.mockImplementation(async (sql: string) => sql.includes("SELECT author_mm_user_id")
    ? [{ author_mm_user_id: authorId }]
    : [{ preview_channel_id: channelId, preview_post_id: previewPostId, preview_digest: previewDigest,
      confirmation_post_id: confirmationPostId }]);
  posts = [post(confirmationPostId, authorId, "создавай"), post(previewPostId, devMattermostBotUserId, preview)];
});

it("rechecks the confirmed draft in the authenticated private channel", async () => {
  expect(await verify(command as never)).toEqual({ channelId, previewPostId, previewDigest, confirmationPostId });
  expect(open).toHaveBeenCalledWith({ authorId, principalId, channelId });
  expect(page).toHaveBeenCalledTimes(2);
  expect(close).toHaveBeenCalledOnce();
});

it("rejects edited confirmation and revoked access", async () => {
  posts[0] = post(confirmationPostId, authorId, "создавай", 1);
  expect(await verify(command as never)).toBeNull();
  expect(close).toHaveBeenCalledOnce();
  authority.mockResolvedValue({ state: "DENIED" });
  await expect(verify(command as never)).rejects.toThrow("DEV_MM_CREATE_DRAFT_ACCESS_DENIED");
});

it("rejects a modified command before reading the draft", async () => {
  await expect(verify({ ...command, payload: { projectKey: "OTHER" } } as never))
    .rejects.toThrow("DEV_MM_CREATE_WORKER_CONFIRMATION_INVALID");
  expect(query).not.toHaveBeenCalled();
});

it("defers when Hermes is unavailable instead of treating the confirmation as rejected", async () => {
  const unavailable = createDevMmCreateWorkerConfirmation({ source, env: {},
    model: async () => { throw new Error("upstream unavailable"); }, open } as never);
  await expect(unavailable(command as never)).rejects.toThrow("DEV_MM_CREATE_CONFIRMATION_UNAVAILABLE");
  expect(close).toHaveBeenCalledOnce();
});

it("rechecks the initiator's group confirmation against the source thread", async () => {
  const sourceId = "e".repeat(26), rootId = "f".repeat(26), otherId = "g".repeat(26);
  query.mockImplementation(async (sql: string) => sql.includes("SELECT author_mm_user_id")
    ? [{ author_mm_user_id: authorId, source_post_id: sourceId }]
    : [{ preview_channel_id: devMattermostChannelId, preview_post_id: previewPostId, preview_digest: previewDigest,
      confirmation_post_id: confirmationPostId }]);
  const groupPost = (id: string, userId: string, message: string) => ({ id, user_id: userId,
    channel_id: devMattermostChannelId, type: "", message, root_id: rootId, delete_at: 0, edit_at: 0 });
  const group = [groupPost(confirmationPostId, authorId, "создавай задачу"), groupPost(otherId, otherId, "да"),
    groupPost(previewPostId, devMattermostBotUserId, preview), groupPost(sourceId, authorId, "@awp-bot создай задачу")];
  const fetchPublicPage = vi.fn(async () => ({ order: group.map((entry) => entry.id),
    posts: Object.fromEntries(group.map((entry) => [entry.id, entry])) }));
  const verifyGroup = createDevMmCreateWorkerConfirmation({ source, env: {}, model, open, fetchPublicPage } as never);
  expect(await verifyGroup(command as never)).toEqual({ channelId: devMattermostChannelId, previewPostId, previewDigest, confirmationPostId });
  expect(open).not.toHaveBeenCalled();
  group[0] = groupPost(confirmationPostId, otherId, "создавай");
  expect(await verifyGroup(command as never)).toBeNull();
});
