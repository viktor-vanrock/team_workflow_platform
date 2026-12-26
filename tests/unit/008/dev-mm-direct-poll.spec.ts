import { expect, it, vi } from "vitest";

import { pollDevMmDirectChannel } from "../../../packages/runtime-composition/src/mattermost/dev-mm-direct-poll.ts";

const principalId = "11111111-1111-4111-8111-111111111111";
const channel = { channelId: "a".repeat(26), authorId: "b".repeat(26), principalId, anchorPostId: "c".repeat(26) };
const lease = { owner: principalId, fence: "1", initialized: true, anchorPostId: null };
const post = (id: string) => ({ id, user_id: channel.authorId, channel_id: channel.channelId,
  type: "", message: "private", root_id: "", delete_at: 0, edit_at: 0 });
const page = (posts: ReturnType<typeof post>[]) => ({ order: posts.map((entry) => entry.id),
  posts: Object.fromEntries(posts.map((entry) => [entry.id, entry])) });

function fixture(posts: ReturnType<typeof post>[]) {
  const store = { renew: vi.fn(async () => {}), nextDirectChannel: vi.fn(async () => channel),
    acceptDirectPage: vi.fn(async () => true), stopDirectChannel: vi.fn(async () => {}) };
  const reader = { page: vi.fn(async () => page(posts)), close: vi.fn() };
  return { store, reader, input: { store, lease, open: vi.fn(async () => reader) } };
}

it("reads only the authorized channel and commits new message ids in order", async () => {
  const newer = "d".repeat(26);
  const { store, reader, input } = fixture([post(newer), post(channel.anchorPostId)]);
  expect(await pollDevMmDirectChannel(input)).toBe("ACCEPTED");
  expect(input.open).toHaveBeenCalledWith(channel);
  expect(store.renew).toHaveBeenCalledOnce();
  expect(store.acceptDirectPage).toHaveBeenCalledWith(lease, channel, newer, [newer]);
  expect(reader.close).toHaveBeenCalledOnce();
});

it("stops only a channel whose anchor disappeared without advancing it", async () => {
  const { store, reader, input } = fixture([post("d".repeat(26))]);
  expect(await pollDevMmDirectChannel(input)).toBe("ANCHOR_MISSING");
  expect(store.stopDirectChannel).toHaveBeenCalledWith(lease, channel);
  expect(store.acceptDirectPage).not.toHaveBeenCalled();
  expect(reader.close).toHaveBeenCalledOnce();
});

it("closes the reader and leaves the cursor untouched on malformed or denied reads", async () => {
  const { store, reader, input } = fixture([{ ...post("d".repeat(26)), channel_id: "e".repeat(26) }]);
  await expect(pollDevMmDirectChannel(input)).rejects.toThrow("DEV_MM_DIRECT_PAGE_INVALID");
  expect(store.acceptDirectPage).not.toHaveBeenCalled();
  expect(reader.close).toHaveBeenCalledOnce();
  const denied = fixture([post(channel.anchorPostId)]);
  denied.store.acceptDirectPage.mockResolvedValue(false);
  expect(await pollDevMmDirectChannel(denied.input)).toBe("DENIED");
  expect(denied.reader.close).toHaveBeenCalledOnce();
});
