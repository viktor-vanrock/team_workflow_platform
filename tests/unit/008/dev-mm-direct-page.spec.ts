import { expect, it, vi } from "vitest";

import { devMattermostBotUserId } from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { readDevMmDirectHistory, readDevMmDirectPage } from "../../../packages/runtime-composition/src/mattermost/dev-mm-direct-page.ts";

const channelId = "a".repeat(26);
const authorId = "b".repeat(26);
const id = (number: number) => number.toString(36).padStart(26, "0");
const post = (number: number, userId = authorId, extra: object = {}) => ({
  id: id(number), user_id: userId, channel_id: channelId, type: "", message: `message ${number}`,
  root_id: "", delete_at: 0, edit_at: 0, ...extra,
});
const page = (posts: ReturnType<typeof post>[]) => ({
  order: posts.map((item) => item.id), posts: Object.fromEntries(posts.map((item) => [item.id, item])),
});

it("initializes without replay and accepts only new unedited user messages in order", async () => {
  const posts = [post(5), post(4, devMattermostBotUserId), post(3, authorId, { edit_at: 1 }), post(2), post(1)];
  const fetchPage = async () => page(posts);
  expect(await readDevMmDirectPage({ channelId, authorId, initialized: false, anchorPostId: null, fetchPage }))
    .toEqual({ state: "INITIALIZED", anchorPostId: id(5) });
  expect(await readDevMmDirectPage({ channelId, authorId, initialized: true, anchorPostId: id(1), fetchPage }))
    .toEqual({ state: "ACCEPTED", anchorPostId: id(5), postIds: [id(2), id(5)] });
});

it("never advances a missing anchor, including beyond the page limit", async () => {
  const fetchPage = vi.fn(async (number: number) => page(Array.from({ length: 50 }, (_, index) => post(number * 50 + index + 1))));
  expect(await readDevMmDirectPage({ channelId, authorId, initialized: true, anchorPostId: id(900), fetchPage }))
    .toEqual({ state: "ANCHOR_MISSING" });
  expect(fetchPage).toHaveBeenCalledTimes(10);
});

it("accepts an initially empty channel and rejects duplicate ids across pages", async () => {
  expect(await readDevMmDirectPage({ channelId, authorId, initialized: true, anchorPostId: null,
    fetchPage: async () => page([post(2), post(1)]) }))
    .toEqual({ state: "ACCEPTED", anchorPostId: id(2), postIds: [id(1), id(2)] });
  const first = Array.from({ length: 50 }, (_, index) => post(index + 1));
  await expect(readDevMmDirectPage({ channelId, authorId, initialized: true, anchorPostId: id(100),
    fetchPage: async (number) => page(number === 0 ? first : [first[0]!]) }))
    .rejects.toThrow("DEV_MM_DIRECT_PAGE_INVALID");
});

it("reads at most 50 earlier messages and excludes edits, deleted posts and later messages", async () => {
  const posts = [post(70), post(69), post(68, devMattermostBotUserId), post(67, authorId, { delete_at: 1 }),
    post(66, authorId, { edit_at: 1 }), ...Array.from({ length: 60 }, (_, index) => post(65 - index))];
  const fetchPage = async (number: number) => page(posts.slice(number * 50, (number + 1) * 50));
  const history = await readDevMmDirectHistory({ channelId, authorId, postId: id(69), fetchPage });
  expect(history).toHaveLength(50);
  expect(history?.at(-1)).toMatchObject({ postId: id(69), role: "USER" });
  expect(history?.at(-2)).toMatchObject({ postId: id(68), role: "BOT" });
  expect(history?.some((entry) => [id(70), id(67), id(66)].includes(entry.postId))).toBe(false);
  expect(await readDevMmDirectHistory({ channelId, authorId, postId: id(66), fetchPage })).toBeNull();
  expect(await readDevMmDirectHistory({ channelId, authorId, postId: id(100), fetchPage })).toBeNull();
});

it("rejects foreign channels, unexpected authors, duplicate posts and invalid timestamps", async () => {
  for (const posts of [
    [post(1, authorId, { channel_id: id(2) })], [post(1, id(3))], [post(1), post(1)],
    [post(1, authorId, { edit_at: -1 })],
  ]) {
    await expect(readDevMmDirectPage({ channelId, authorId, initialized: true, anchorPostId: null, fetchPage: async () => page(posts) }))
      .rejects.toThrow("DEV_MM_DIRECT_PAGE_INVALID");
  }
});
