import { createHash } from "node:crypto";

import { expect, it, vi } from "vitest";

import { devMattermostBotUserId } from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { findDevMmCreateThreadPreview, verifyDevMmCreateThreadConfirmation, verifyDevMmCreateThreadPreview } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-thread-confirmation.ts";

const channelId = "a".repeat(26);
const rootId = "b".repeat(26);
const authorId = "c".repeat(26);
const otherId = "d".repeat(26);
const id = (number: number) => number.toString(36).padStart(26, "0");
const post = (number: number, userId: string, extra: object = {}) => ({
  id: id(number), channel_id: channelId, root_id: rootId, user_id: userId, type: "",
  message: `message ${number}`, delete_at: 0, edit_at: 0, ...extra,
});
const page = (posts: ReturnType<typeof post>[]) => ({
  order: posts.map((item) => item.id), posts: Object.fromEntries(posts.map((item) => [item.id, item])),
});

it("accepts only the initiator's confirmation in the same thread despite other participants", async () => {
  const preview = post(1, devMattermostBotUserId);
  const reply = post(4, authorId, { message: "создавай задачу" });
  const interpret = vi.fn(async () => "CONFIRM" as const);
  const verify = (posts: ReturnType<typeof post>[]) => verifyDevMmCreateThreadConfirmation({
    channelId, rootId, authorId, previewPostId: preview.id, confirmationPostId: reply.id,
    previewDigest: createHash("sha256").update(preview.message).digest("hex"),
    fetchPage: async () => page(posts), interpret,
  });
  expect(await verify([reply, post(3, otherId), post(2, devMattermostBotUserId), preview])).toBe(true);
  expect(interpret).toHaveBeenCalledWith({ preview: preview.message, reply: "создавай задачу" });
  expect(await verify([post(4, authorId, { message: "да" }), post(3, otherId), preview])).toBe(false);
  expect(await verify([post(4, authorId, { message: "да" }), preview])).toBe(true);
  expect(await verify([post(4, otherId), preview])).toBe(false);
  expect(await verify([post(4, authorId, { root_id: id(9) }), preview])).toBe(false);
  expect(await verify([reply, post(3, authorId), preview])).toBe(false);
  expect(await verify([reply, post(1, devMattermostBotUserId, { root_id: id(9) })])).toBe(false);
  expect(await verify([post(4, authorId, { edit_at: 1 }), preview])).toBe(false);
});

it("rejects confirmation that changes while it is interpreted", async () => {
  const preview = post(1, devMattermostBotUserId);
  let posts = [post(2, authorId, { message: "да" }), preview];
  expect(await verifyDevMmCreateThreadConfirmation({ channelId, rootId, authorId, previewPostId: id(1), confirmationPostId: id(2),
    previewDigest: createHash("sha256").update(preview.message).digest("hex"), fetchPage: async () => page(posts),
    interpret: async () => { posts = [post(2, authorId, { message: "нет", edit_at: 1 }), preview]; return "CONFIRM"; },
  })).toBe(false);
});

it("finds only the initiator's presented draft in the same thread", async () => {
  const findPresented = vi.fn(async (_channel: string, postId: string) => postId === id(1)
    ? { id: "own-draft", preview: "preview" } : null);
  const lookup = (posts: ReturnType<typeof post>[]) => findDevMmCreateThreadPreview({ channelId, rootId, authorId,
    postId: id(4), fetchPage: async () => page(posts), findPresented });
  expect(await lookup([post(4, authorId), post(3, otherId), post(2, devMattermostBotUserId), post(1, devMattermostBotUserId)]))
    .toEqual({ id: "own-draft", preview: "preview", postId: id(1) });
  expect(await lookup([post(4, otherId), post(1, devMattermostBotUserId)])).toBeNull();
  expect(await lookup([post(4, authorId), post(3, authorId), post(1, devMattermostBotUserId)])).toBeNull();
  expect(await lookup([post(4, authorId), post(1, devMattermostBotUserId, { root_id: id(9) })])).toBeNull();
});

it("verifies the exact unedited bot preview in the correct thread", async () => {
  const preview = post(1, devMattermostBotUserId);
  const verify = (posts: ReturnType<typeof post>[]) => verifyDevMmCreateThreadPreview({ channelId, rootId,
    previewPostId: preview.id, previewDigest: createHash("sha256").update(preview.message).digest("hex"),
    fetchPage: async () => page(posts) });
  expect(await verify([preview])).toBe(true);
  expect(await verify([post(1, otherId)])).toBe(false);
  expect(await verify([post(1, devMattermostBotUserId, { root_id: id(9) })])).toBe(false);
  expect(await verify([post(1, devMattermostBotUserId, { message: "changed" })])).toBe(false);
  expect(await verify([post(1, devMattermostBotUserId, { edit_at: 1 })])).toBe(false);
});
