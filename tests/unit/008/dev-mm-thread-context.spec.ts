import { expect, it, vi } from "vitest";

import { devMattermostBotUserId } from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { readDevMmThreadPrivateReplies } from "../../../packages/runtime-composition/src/mattermost/dev-mm-thread-context.ts";

const channelId = "a".repeat(26);
const authorId = "b".repeat(26);
const principalId = "11111111-1111-4111-8111-111111111111";
const sourceId = "c".repeat(26);
const id = (number: number) => number.toString(36).padStart(26, "0");
const post = (number: number, extra: object = {}) => ({ id: id(number), user_id: devMattermostBotUserId,
  channel_id: channelId, type: "", message: `reply ${number}`, root_id: "", delete_at: 0, edit_at: 0, ...extra });

it("includes only confirmed replies for the same author's public sources", async () => {
  const posts = [post(5, { edit_at: 1 }), post(4), post(3), post(2), post(1)];
  const close = vi.fn();
  const channel = { channelId, authorId, principalId, anchorPostId: id(1) };
  const store = { directChannelForAuthor: vi.fn().mockResolvedValue(channel), renew: vi.fn(),
    resolveDirectOrigin: vi.fn(async (_lease: unknown, _channel: unknown, postId: string) =>
      postId === id(2) ? null : { sourceKind: "PUBLIC", sourcePostId: postId === id(3) ? id(99) : sourceId }),
    isDirectClarificationPrompt: vi.fn(async (_lease: unknown, _channel: unknown, postId: string) => postId === id(4)) };
  const open = vi.fn(async () => ({ page: vi.fn(async () => ({ order: posts.map((entry) => entry.id),
    posts: Object.fromEntries(posts.map((entry) => [entry.id, entry])) })), close }));
  const result = await readDevMmThreadPrivateReplies({ store: store as never, lease: {} as never, authorId, principalId,
    sourcePostIds: [sourceId], open: open as never });
  expect(result).toEqual([{ postId: id(1), sourcePostId: sourceId, message: "reply 1" }]);
  expect(close).toHaveBeenCalledOnce();
});

it("does not open an inactive or unauthorized channel", async () => {
  const open = vi.fn();
  const store = { directChannelForAuthor: vi.fn().mockResolvedValue(null) };
  expect(await readDevMmThreadPrivateReplies({ store: store as never, lease: {} as never, authorId, principalId,
    sourcePostIds: [sourceId], open: open as never })).toEqual([]);
  expect(open).not.toHaveBeenCalled();
});
