import { expect, it, vi } from "vitest";

import { devMattermostBotUserId } from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { isDevMmDirectChannelActive } from "../../../packages/runtime-composition/src/mattermost/dev-mm-direct-authority.ts";
import { readDevMmDirectContext } from "../../../packages/runtime-composition/src/mattermost/dev-mm-direct-context.ts";

vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-direct-authority.ts", () => ({ isDevMmDirectChannelActive: vi.fn() }));

const principalId = "11111111-1111-4111-8111-111111111111";
const item = { authorId: "a".repeat(26), channelId: "b".repeat(26), principalId, postId: "c".repeat(26), anchorPostId: "d".repeat(26) };
const lease = { owner: principalId, fence: "1", initialized: true, anchorPostId: null };
const post = (id: string, userId: string, message: string) => ({ id, user_id: userId, channel_id: item.channelId,
  type: "", message, root_id: "", delete_at: 0, edit_at: 0 });
const page = (posts: ReturnType<typeof post>[]) => ({ order: posts.map((entry) => entry.id),
  posts: Object.fromEntries(posts.map((entry) => [entry.id, entry])) });

it("passes only confirmed bot responses and the same user's messages, after checking access", async () => {
  const known = "e".repeat(26);
  const unknown = "f".repeat(26);
  const sourcePostId = "g".repeat(26);
  const source = { transaction: async (callback: (manager: object) => Promise<unknown>) => await callback({}) };
  const store = { renew: vi.fn(async () => {}), directClarificationState: vi.fn(async () => "NONE" as const), isDirectClarificationPrompt: vi.fn(async () => false), resolveDirectOrigin: vi.fn(async (_lease, _item, id: string) => id === known ? { sourcePostId, sourceKind: "PUBLIC" as const } : null) };
  const fetchPage = vi.fn(async () => page([post(item.postId, item.authorId, "статус?"),
    post(unknown, devMattermostBotUserId, "unconfirmed"), post(known, devMattermostBotUserId, "задачи"),
    post("h".repeat(26), item.authorId, "раньше") ]));
  vi.mocked(isDevMmDirectChannelActive).mockReset().mockResolvedValue(true);
  const context = await readDevMmDirectContext({ source: source as never, env: {}, store, lease, item, fetchPage });
  expect(context).toEqual([
    { postId: "h".repeat(26), role: "USER", message: "раньше", rootId: "" },
    { postId: known, role: "BOT", message: "задачи", rootId: "", origin: { sourcePostId, sourceKind: "PUBLIC" } },
    { postId: item.postId, role: "USER", message: "статус?", rootId: "" },
  ]);
  expect(isDevMmDirectChannelActive).toHaveBeenCalledTimes(2);
  vi.mocked(isDevMmDirectChannelActive).mockResolvedValue(false);
  fetchPage.mockClear();
  expect(await readDevMmDirectContext({ source: source as never, env: {}, store, lease, item, fetchPage })).toBeNull();
  expect(fetchPage).not.toHaveBeenCalled();
});

it("drops oldest messages to stay within the Hermes request bound", async () => {
  const source = { transaction: async (callback: (manager: object) => Promise<unknown>) => await callback({}) };
  const store = { renew: vi.fn(async () => {}), directClarificationState: vi.fn(async () => "NONE" as const), isDirectClarificationPrompt: vi.fn(async () => false), resolveDirectOrigin: vi.fn(async () => null) };
  const posts = [post(item.postId, item.authorId, "текущий"), ...["e", "f", "g", "h"].map((id) => post(id.repeat(26), item.authorId, "я".repeat(2000)))];
  vi.mocked(isDevMmDirectChannelActive).mockReset().mockResolvedValue(true);
  const context = await readDevMmDirectContext({ source: source as never, env: {}, store, lease, item, fetchPage: async () => page(posts) });
  expect(context?.length).toBeLessThan(posts.length);
  expect(context?.at(-1)?.postId).toBe(item.postId);
  expect(context?.reduce((length, entry) => length + entry.message.length, 0)).toBeLessThanOrEqual(6000);
});

it("does not expose clarification options or an ordinal choice as a new identity source", async () => {
  const source = { transaction: async (callback: (manager: object) => Promise<unknown>) => await callback({}) };
  const promptId = "e".repeat(26);
  const choiceId = "f".repeat(26);
  const resultId = "g".repeat(26);
  const store = {
    renew: vi.fn(async () => {}),
    directClarificationState: vi.fn(async (_lease, candidate: typeof item) => candidate.postId === choiceId ? "CONSUMED" as const : "NONE" as const),
    isDirectClarificationPrompt: vi.fn(async (_lease, _item, postId: string) => postId === promptId),
    resolveDirectOrigin: vi.fn(async () => ({ sourcePostId: "h".repeat(26), sourceKind: "PUBLIC" as const })),
  };
  const choice = { ...post(choiceId, item.authorId, "первого"), root_id: promptId };
  const posts = [post(item.postId, item.authorId, "какой статус?"), post(resultId, devMattermostBotUserId, "Иванов: QA-1"), choice,
    post(promptId, devMattermostBotUserId, "1. Иванов 2. Иванов")];
  vi.mocked(isDevMmDirectChannelActive).mockReset().mockResolvedValue(true);
  const result = await readDevMmDirectContext({ source: source as never, env: {}, store, lease, item, fetchPage: async () => page(posts) });
  expect(result?.map((entry) => entry.postId)).toEqual([resultId, item.postId]);
});
