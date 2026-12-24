import { expect, it, vi } from "vitest";

import { answerDevMmDirect } from "../../../packages/runtime-composition/src/mattermost/dev-mm-direct-answer.ts";
import { readDevMmDirectContext } from "../../../packages/runtime-composition/src/mattermost/dev-mm-direct-context.ts";
import { deliverDevMmDirect } from "../../../packages/runtime-composition/src/mattermost/dev-mm-direct-delivery.ts";
import { processDevMmDirect } from "../../../packages/runtime-composition/src/mattermost/dev-mm-direct-loop.ts";

vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-direct-answer.ts", () => ({ answerDevMmDirect: vi.fn() }));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-direct-context.ts", () => ({ readDevMmDirectContext: vi.fn() }));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-direct-delivery.ts", () => ({ deliverDevMmDirect: vi.fn() }));

function fixture() {
  const principalId = "11111111-1111-4111-8111-111111111111";
  const item = { authorId: "a".repeat(26), channelId: "b".repeat(26), principalId, postId: "c".repeat(26), anchorPostId: "d".repeat(26) };
  const lease = { owner: principalId, fence: "1", initialized: true, anchorPostId: null };
  const context = [{ postId: item.postId, role: "USER" as const, message: "статус?", rootId: "" }];
  const store = { finishDirect: vi.fn(async () => {}), deferDirect: vi.fn(async () => {}), directClarificationState: vi.fn(async () => "NONE") };
  const reader = { page: vi.fn(), close: vi.fn() };
  vi.mocked(readDevMmDirectContext).mockReset().mockResolvedValue(context);
  vi.mocked(answerDevMmDirect).mockReset().mockResolvedValue({ state: "ANSWER", text: "ответ" });
  vi.mocked(deliverDevMmDirect).mockReset().mockResolvedValue({ code: "DELIVERED", retryAfterMs: 0 });
  return { item, lease, context, store, reader, input: { source: {} as never, env: {}, store: store as never, lease, item,
    authorization: {} as never, open: vi.fn(async () => reader), fetchPublicPage: vi.fn(), classify: vi.fn(), planDirect: vi.fn(),
    readIdentity: vi.fn(), post: vi.fn() } };
}

it("defers an active clarification and does not send a duplicate response", async () => {
  const { input, store, reader, item, lease } = fixture();
  store.directClarificationState.mockResolvedValue("WAIT");
  await processDevMmDirect(input);
  expect(store.deferDirect).toHaveBeenCalledWith(lease, item);
  expect(deliverDevMmDirect).not.toHaveBeenCalled();
  expect(reader.close).toHaveBeenCalledOnce();
});

it("skips a consumed choice without treating it as a new request", async () => {
  const { input, store, item, lease } = fixture();
  store.directClarificationState.mockResolvedValue("CONSUMED");
  await processDevMmDirect(input);
  expect(store.finishDirect).toHaveBeenCalledWith(lease, item, "SKIPPED");
  expect(deliverDevMmDirect).not.toHaveBeenCalled();
});

it("rechecks context and answer before sending and refuses changed messages", async () => {
  const { input, context, reader } = fixture();
  await processDevMmDirect(input);
  const delivery = vi.mocked(deliverDevMmDirect).mock.calls[0]![0];
  expect(await delivery.beforeSend()).toBe(true);
  vi.mocked(readDevMmDirectContext).mockResolvedValue([{ ...context[0]!, message: "изменено" }]);
  expect(await delivery.beforeSend()).toBe(false);
  expect(reader.close).toHaveBeenCalledOnce();
});

it("defers a rate-limited response instead of dropping the user's message", async () => {
  const { input, store, item, lease } = fixture();
  vi.mocked(deliverDevMmDirect).mockResolvedValue({ code: "DENIED", retryAfterMs: 0 });
  await processDevMmDirect(input);
  expect(store.deferDirect).toHaveBeenCalledWith(lease, item);
  expect(store.finishDirect).not.toHaveBeenCalled();
});
