import { createHash } from "node:crypto";

import { expect, it, vi } from "vitest";

import { DevMmCreateDraftStore } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-draft-store.ts";
import { renderDevMmCreatePreview } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-preview.ts";

const scope = { workspaceId: "11111111-1111-4111-8111-111111111111", projectId: "22222222-2222-4222-8222-222222222222",
  principalId: "33333333-3333-4333-8333-333333333333", authorId: "a".repeat(26) };
const draftId = "44444444-4444-4444-8444-444444444444";

it("does not accept a preview that differs from the stored draft", async () => {
  const query = vi.fn().mockResolvedValue([{ draft: { summary: "Настоящее название" } }]);
  const source = { transaction: async (work: (manager: { query: typeof query }) => Promise<unknown>) =>
    await work({ query }) };
  const verify = vi.fn().mockResolvedValue(true);
  const store = new DevMmCreateDraftStore(source as never, scope, async () => true,
    { preview: verify, confirmation: async () => true });
  const preview = { draftId, channelId: "b".repeat(26), postId: "c".repeat(26) };
  await expect(store.presented({ ...preview, preview: "Другое название" })).rejects.toThrow("PREVIEW_MISMATCH");
  expect(verify).not.toHaveBeenCalled();
  query.mockResolvedValueOnce([{ draft: { summary: "Настоящее название" } }]).mockResolvedValueOnce([{ id: draftId }]);
  await expect(store.presented({ ...preview, preview: renderDevMmCreatePreview({ summary: "Настоящее название" }) }))
    .resolves.toBe(true);
  expect(verify).toHaveBeenCalledOnce();
});

it("does not expose a stored draft without current authorization", async () => {
  const query = vi.fn();
  const source = { transaction: async (work: (manager: { query: typeof query }) => Promise<unknown>) =>
    await work({ query }) };
  const store = new DevMmCreateDraftStore(source as never, scope, async () => false,
    { preview: async () => true, confirmation: async () => true });
  await expect(store.preview(draftId)).rejects.toThrow("ACCESS_DENIED");
  expect(query).not.toHaveBeenCalled();
});

it("finds only an authorized unambiguous presented preview with an intact digest", async () => {
  const draft = { summary: "Задача" };
  const preview = renderDevMmCreatePreview(draft);
  const row = { id: draftId, draft, preview_digest: createHash("sha256").update(preview).digest("hex") };
  const query = vi.fn().mockResolvedValue([row]);
  const source = { transaction: async (work: (manager: { query: typeof query }) => Promise<unknown>) => await work({ query }) };
  const store = new DevMmCreateDraftStore(source as never, scope, async () => true,
    { preview: async () => true, confirmation: async () => true });
  const channel = "b".repeat(26);
  const post = "c".repeat(26);
  await expect(store.findPresented(channel, post)).resolves.toEqual({ id: draftId, preview });
  expect(query.mock.calls[0]?.[1]).toEqual([scope.workspaceId, scope.projectId, scope.principalId, scope.authorId, channel, post]);
  query.mockResolvedValueOnce([row, row]);
  await expect(store.findPresented(channel, post)).resolves.toBeNull();
  query.mockResolvedValueOnce([{ ...row, preview_digest: "0".repeat(64) }]);
  await expect(store.findPresented(channel, post)).rejects.toThrow("PREVIEW_MISMATCH");
  const denied = new DevMmCreateDraftStore(source as never, scope, async () => false,
    { preview: async () => true, confirmation: async () => true });
  await expect(denied.findPresented(channel, post)).rejects.toThrow("ACCESS_DENIED");
});

it("enqueues the returned immutable draft inside the confirmation transaction", async () => {
  const draft = { summary: "Задача" };
  const query = vi.fn().mockResolvedValue([{ draft }]);
  const manager = { query };
  const source = { transaction: async (work: (transactionManager: typeof manager) => Promise<unknown>) => await work(manager) };
  const verify = vi.fn().mockResolvedValue(true);
  const enqueue = vi.fn().mockResolvedValue(undefined);
  const store = new DevMmCreateDraftStore(source as never, scope, async () => true,
    { preview: async () => true, confirmation: verify });
  const input = { draftId, channelId: "b".repeat(26), previewPostId: "c".repeat(26),
    preview: "shown", confirmationPostId: "d".repeat(26), enqueue };
  expect(await store.confirmAndEnqueue(input)).toBe(true);
  expect(enqueue).toHaveBeenCalledExactlyOnceWith(manager, draft);
  query.mockResolvedValueOnce([]);
  expect(await store.confirmAndEnqueue(input)).toBe(false);
  expect(enqueue).toHaveBeenCalledOnce();
  verify.mockResolvedValueOnce(false);
  await expect(store.confirmAndEnqueue(input)).rejects.toThrow("CONFIRMATION_UNVERIFIED");
  expect(enqueue).toHaveBeenCalledOnce();
});

it("verifies the stored confirmation without claiming the draft", async () => {
  const proof = { channelId: "b".repeat(26), previewPostId: "c".repeat(26),
    previewDigest: "a".repeat(64), confirmationPostId: "d".repeat(26) };
  const query = vi.fn().mockResolvedValue([{ preview_channel_id: proof.channelId,
    preview_post_id: proof.previewPostId, preview_digest: proof.previewDigest,
    confirmation_post_id: proof.confirmationPostId }]);
  const source = { transaction: async (work: (manager: { query: typeof query }) => Promise<unknown>) => await work({ query }) };
  const verify = vi.fn().mockResolvedValue(true);
  const store = new DevMmCreateDraftStore(source as never, scope, async () => true,
    { preview: async () => true, confirmation: verify });
  await expect(store.verifiedConfirmation(draftId)).resolves.toEqual(proof);
  expect(verify).toHaveBeenCalledExactlyOnceWith(scope, proof);
  expect(query).toHaveBeenCalledTimes(1);
  verify.mockResolvedValueOnce(false);
  await expect(store.verifiedConfirmation(draftId)).rejects.toThrow("CONFIRMATION_UNVERIFIED");
  query.mockResolvedValueOnce([]);
  await expect(store.verifiedConfirmation(draftId)).resolves.toBeNull();
});
