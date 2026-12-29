import { createHash } from "node:crypto";

import { expect, it, vi } from "vitest";

import { devMattermostBotUserId } from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import {
  createDevMmAssignConfirmationVerifier,
  interpretDevMmAssignConfirmation,
  processDevMmAssignConfirmation,
} from "../../../packages/runtime-composition/src/mattermost/dev-mm-assign-confirmation.ts";

const channelId = "a".repeat(26),
  rootId = "b".repeat(26),
  authorId = "c".repeat(26),
  otherId = "d".repeat(26);
const previewPostId = "e".repeat(26),
  confirmationPostId = "f".repeat(26);
const preview = "Проверьте изменение исполнителя";
const previewDigest = createHash("sha256").update(preview).digest("hex");
const post = (id: string, user: string, message: string) => ({
  id,
  user_id: user,
  message,
  root_id: rootId,
  channel_id: channelId,
  type: "",
  delete_at: 0,
  edit_at: 0,
});

it("accepts only an explicit assignment confirmation", () => {
  expect(
    interpretDevMmAssignConfirmation("@awp-bot подтверждаю изменение исполнителя задачи!"),
  ).toBe("CONFIRM");
  for (const reply of [
    "да",
    "создай задачу",
    "не подтверждаю изменение исполнителя задачи",
    "подтверждаю изменение исполнителя задачи, но не сейчас",
    "@awp-bot",
  ])
    expect(interpretDevMmAssignConfirmation(reply)).toBe("OTHER");
});

it("verifies the author's confirmation in the original thread, not another participant's", async () => {
  let reply = post(confirmationPostId, authorId, "подтверждаю изменение исполнителя задачи");
  const bot = post(previewPostId, devMattermostBotUserId, preview);
  const fetchPage = async () => ({
    order: [reply.id, bot.id],
    posts: { [reply.id]: reply, [bot.id]: bot },
  });
  const scope = { channelId, rootId, authorId };
  const verifier = createDevMmAssignConfirmationVerifier({ ...scope, fetchPage });
  const proof = { previewPostId, previewDigest, confirmationPostId };
  expect(await verifier.preview(scope, proof)).toBe(true);
  expect(await verifier.confirmation(scope, proof)).toBe(true);
  reply = post(confirmationPostId, otherId, "подтверждаю изменение исполнителя задачи");
  expect(await verifier.confirmation(scope, proof)).toBe(false);
  expect(await verifier.confirmation({ ...scope, authorId: otherId }, proof)).toBe(false);
});

it("confirms the matching author's presented draft without executing an effect", async () => {
  const reply = post(confirmationPostId, authorId, "подтверждаю изменение исполнителя задачи");
  const bot = post(previewPostId, devMattermostBotUserId, preview);
  const store = {
    findPresented: vi.fn(async () => ({ id: "draft", preview })),
    confirm: vi.fn(async () => true),
  };
  const result = await processDevMmAssignConfirmation({
    channelId,
    rootId,
    authorId,
    postId: confirmationPostId,
    enqueue: vi.fn(),
    fetchPage: async () => ({
      order: [reply.id, bot.id],
      posts: { [reply.id]: reply, [bot.id]: bot },
    }),
    store,
  });
  expect(result).toEqual({ state: "CONFIRMED", id: "draft" });
  expect(store.confirm).toHaveBeenCalledWith({
    id: "draft",
    previewPostId,
    preview,
    confirmationPostId,
    enqueue: expect.any(Function),
  });
});
