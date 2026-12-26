import { expect, it, vi } from "vitest";

import { devMattermostBotUserId } from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { isDevMmDirectDeliveryActive } from "../../../packages/runtime-composition/src/mattermost/dev-mm-direct-authority.ts";
import { deliverDevMmDirect } from "../../../packages/runtime-composition/src/mattermost/dev-mm-direct-delivery.ts";

vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-direct-authority.ts", () => ({ isDevMmDirectDeliveryActive: vi.fn() }));

const principalId = "11111111-1111-4111-8111-111111111111";
const item = { authorId: "a".repeat(26), channelId: "b".repeat(26), principalId, postId: "c".repeat(26), anchorPostId: "d".repeat(26) };
const lease = { owner: principalId, fence: "1", initialized: true, anchorPostId: null };
const botPostId = "e".repeat(26);
const sourcePostId = "f".repeat(26);

function fixture() {
  vi.mocked(isDevMmDirectDeliveryActive).mockReset().mockResolvedValue(true);
  const source = { transaction: async (callback: (manager: object) => Promise<unknown>) => await callback({}) };
  const store = { renew: vi.fn(async () => {}), reserveDirectDelivery: vi.fn(async () => true), finishDirect: vi.fn(async () => {}) };
  const gate = { claim: vi.fn(), acceptDirectChannel: vi.fn(), close: vi.fn() };
  const authorization = { directDelivery: () => gate };
  const post = vi.fn().mockResolvedValueOnce(Response.json({ id: item.channelId }))
    .mockResolvedValueOnce(Response.json({ id: botPostId, channel_id: item.channelId, user_id: devMattermostBotUserId,
      message: "answer", root_id: "", type: "", delete_at: 0 }));
  const beforeSend = vi.fn(async () => true);
  return { store, gate, post, beforeSend, input: { source: source as never, env: {}, store, lease,
    authorization: authorization as never, item, text: "answer", origin: { sourcePostId, sourceKind: "PUBLIC" as const }, beforeSend, post } };
}

it("rechecks permissions and facts before each send and records the validated response", async () => {
  const { input, store, beforeSend, post, gate } = fixture();
  expect(await deliverDevMmDirect(input)).toEqual({ code: "DELIVERED", retryAfterMs: 0 });
  expect(post).toHaveBeenCalledTimes(2);
  expect(beforeSend).toHaveBeenCalledTimes(2);
  expect(isDevMmDirectDeliveryActive).toHaveBeenCalledTimes(4);
  expect(store.finishDirect).toHaveBeenCalledWith(lease, item, "SENT", { botPostId, sourcePostId, sourceKind: "PUBLIC" });
  expect(gate.close).toHaveBeenCalledOnce();
});

it("records agent evidence together with the confirmed direct response", async () => {
  const { input, store } = fixture();
  const evidence = { answer: "answer", reads: [] };
  expect((await deliverDevMmDirect({ ...input, agentEvidence: evidence })).code).toBe("DELIVERED");
  expect(store.finishDirect).toHaveBeenCalledWith(lease, item, "SENT", { botPostId, sourcePostId, sourceKind: "PUBLIC", evidence });
});

it("provides only the validated sent post to a preview recorder", async () => {
  const { input, store } = fixture();
  const onDeliveredPost = vi.fn(async () => {});
  expect((await deliverDevMmDirect({ ...input, onDeliveredPost })).code).toBe("DELIVERED");
  expect(onDeliveredPost).toHaveBeenCalledExactlyOnceWith({ channelId: item.channelId, postId: botPostId, text: "answer" });
  expect(onDeliveredPost.mock.invocationCallOrder[0]).toBeLessThan(store.finishDirect.mock.invocationCallOrder[0]!);
});

it("does not record a preview for an invalid response and fails closed if recording fails", async () => {
  const invalid = fixture();
  invalid.post.mockReset().mockResolvedValueOnce(Response.json({ id: item.channelId }))
    .mockResolvedValueOnce(Response.json({ id: botPostId, channel_id: item.channelId, user_id: item.authorId,
      message: "answer", root_id: "", type: "", delete_at: 0 }));
  const onDeliveredPost = vi.fn(async () => {});
  expect((await deliverDevMmDirect({ ...invalid.input, onDeliveredPost })).code).toBe("AMBIGUOUS");
  expect(onDeliveredPost).not.toHaveBeenCalled();
  const failure = fixture();
  expect((await deliverDevMmDirect({ ...failure.input, onDeliveredPost: async () => { throw new Error("unavailable"); } })).code)
    .toBe("AMBIGUOUS");
  expect(failure.post).toHaveBeenCalledTimes(2);
  expect(failure.store.finishDirect).toHaveBeenCalledWith(lease, item, "UNKNOWN");
});

it("does not send the message if permissions or facts change after opening the channel", async () => {
  const { input, store, post, beforeSend } = fixture();
  beforeSend.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect((await deliverDevMmDirect(input)).code).toBe("AMBIGUOUS");
  expect(post).toHaveBeenCalledOnce();
  expect(store.finishDirect).toHaveBeenCalledWith(lease, item, "UNKNOWN");
});

it("rechecks permissions after the potentially slow fact check", async () => {
  const { input, post, store } = fixture();
  vi.mocked(isDevMmDirectDeliveryActive).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect((await deliverDevMmDirect(input)).code).toBe("AMBIGUOUS");
  expect(post).not.toHaveBeenCalled();
  expect(store.finishDirect).toHaveBeenCalledWith(lease, item, "UNKNOWN");
});

it("records an unknown outcome after a timeout and does not attempt a second post", async () => {
  const { input, store, post } = fixture();
  post.mockReset().mockRejectedValueOnce(new DOMException("timeout", "TimeoutError"));
  expect((await deliverDevMmDirect(input)).code).toBe("AMBIGUOUS");
  expect(post).toHaveBeenCalledOnce();
  expect(store.finishDirect).toHaveBeenCalledWith(lease, item, "UNKNOWN");
});

it("rejects a response from the wrong author and sends nothing when reservation fails", async () => {
  const invalid = fixture();
  invalid.post.mockReset().mockResolvedValueOnce(Response.json({ id: item.channelId }))
    .mockResolvedValueOnce(Response.json({ id: botPostId, channel_id: item.channelId, user_id: item.authorId,
      message: "answer", root_id: "", type: "", delete_at: 0 }));
  expect((await deliverDevMmDirect(invalid.input)).code).toBe("AMBIGUOUS");
  expect(invalid.store.finishDirect).toHaveBeenCalledWith(lease, item, "UNKNOWN");
  const denied = fixture();
  denied.store.reserveDirectDelivery.mockResolvedValue(false);
  expect((await deliverDevMmDirect(denied.input)).code).toBe("DENIED");
  expect(denied.post).not.toHaveBeenCalled();
  expect(denied.store.finishDirect).not.toHaveBeenCalled();
});
