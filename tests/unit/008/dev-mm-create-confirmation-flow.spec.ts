import { expect, it, vi } from "vitest";

import { devMattermostBotUserId } from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { processDevMmCreateConfirmation } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-confirmation-flow.ts";

it("enqueues only after a verified confirmation of a presented draft", async () => {
  const authorId = "a".repeat(26);
  const channelId = "b".repeat(26);
  const postId = "c".repeat(26);
  const previewId = "d".repeat(26);
  const post = (id: string, userId: string) => ({ id, user_id: userId, channel_id: channelId,
    type: "", message: "text", root_id: "", delete_at: 0, edit_at: 0 });
  const posts = [post(postId, authorId), post(previewId, devMattermostBotUserId)];
  const store = { findPresented: vi.fn().mockResolvedValue({ id: "draft", preview: "preview" }),
    confirmAndEnqueue: vi.fn<Parameters<typeof processDevMmCreateConfirmation>[0]["store"]["confirmAndEnqueue"]>().mockResolvedValue(true) };
  const enqueue = vi.fn().mockResolvedValue(undefined);
  const input = { authorId, channelId, postId, fetchPage: async () => ({ order: posts.map((item) => item.id),
    posts: Object.fromEntries(posts.map((item) => [item.id, item])) }), store, enqueue };
  expect(await processDevMmCreateConfirmation(input)).toEqual({ state: "QUEUED" });
  expect(store.confirmAndEnqueue).toHaveBeenCalledWith({ draftId: "draft", channelId, previewPostId: previewId,
    preview: "preview", confirmationPostId: postId, enqueue: expect.any(Function) });
  const callback = store.confirmAndEnqueue.mock.calls[0]![0].enqueue;
  const manager = {} as Parameters<typeof callback>[0];
  const snapshot = { summary: "task" };
  await callback(manager, snapshot);
  expect(enqueue).toHaveBeenCalledExactlyOnceWith(manager, snapshot, "draft");
  store.confirmAndEnqueue.mockResolvedValueOnce(false);
  expect(await processDevMmCreateConfirmation(input)).toEqual({ state: "NOT_CONFIRMED" });
  expect(enqueue).toHaveBeenCalledOnce();
  store.confirmAndEnqueue.mockRejectedValueOnce(new Error("DEV_MM_CREATE_CONFIRMATION_UNVERIFIED"));
  expect(await processDevMmCreateConfirmation(input)).toEqual({ state: "NOT_CONFIRMED" });
  store.findPresented.mockResolvedValueOnce(null);
  expect(await processDevMmCreateConfirmation(input)).toEqual({ state: "NO_PREVIEW" });
  expect(store.confirmAndEnqueue).toHaveBeenCalledTimes(3);
});

it("selects only the initiator's draft in the current group thread", async () => {
  const authorId = "a".repeat(26), otherId = "e".repeat(26), channelId = "b".repeat(26);
  const postId = "c".repeat(26), previewId = "d".repeat(26), threadRootId = "f".repeat(26);
  const post = (id: string, userId: string) => ({ id, user_id: userId, channel_id: channelId,
    type: "", message: "text", root_id: threadRootId, delete_at: 0, edit_at: 0 });
  const posts = [post(postId, authorId), post("g".repeat(26), otherId), post(previewId, devMattermostBotUserId)];
  const store = { findPresented: vi.fn().mockResolvedValue({ id: "draft", preview: "preview" }),
    confirmAndEnqueue: vi.fn().mockResolvedValue(true) };
  const input = { authorId, channelId, postId, threadRootId, fetchPage: async () => ({ order: posts.map((item) => item.id),
    posts: Object.fromEntries(posts.map((item) => [item.id, item])) }), store, enqueue: vi.fn() };
  expect(await processDevMmCreateConfirmation(input)).toEqual({ state: "QUEUED" });
  expect(store.confirmAndEnqueue).toHaveBeenCalledWith(expect.objectContaining({ draftId: "draft", confirmationPostId: postId }));
  posts[0] = post(postId, otherId);
  expect(await processDevMmCreateConfirmation(input)).toEqual({ state: "NO_PREVIEW" });
  expect(store.confirmAndEnqueue).toHaveBeenCalledTimes(1);
});
