import { describe, expect, it, vi } from "vitest";

import {
  deliverDevMmPoll,
  deliverDevMmPublic,
} from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-delivery.ts";

const lease = { owner: "owner", fence: "1", initialized: true, anchorPostId: null };
const postId = "a".repeat(26);
const authorId = "b".repeat(26);
const channelId = "c".repeat(26);

function fixture() {
  let reserved = false;
  const store = {
    renew: vi.fn(async () => {}),
    reserveDm: vi.fn(async () => {
      if (reserved) return false;
      reserved = true;
      return true;
    }),
    recordDm: vi.fn(async () => {}),
    reserveThread: vi.fn(async () => true),
    recordThread: vi.fn(async () => {}),
    finish: vi.fn(async () => {}),
    defer: vi.fn(async () => {}),
  };
  const authorization = {
    delivery: () => ({
      claim: () => {},
      acceptDirectChannel: () => {},
      confirmDm: () => {},
      close: () => {},
    }),
  };
  const input = {
    store,
    authorization: authorization as never,
    lease,
    postId,
    authorId,
    text: "answer",
    bound: true,
  };
  return { store, input };
}

describe("dev polling at-most-once delivery", () => {
  it("records success before posting the neutral thread", async () => {
    const { input, store } = fixture();
    const post = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ id: channelId }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }));
    expect(await deliverDevMmPoll({ ...input, post })).toEqual({
      code: "DELIVERED",
      httpStatus: 201,
      retryAfterMs: 0,
    });
    expect(post).toHaveBeenCalledTimes(3);
    expect(store.recordDm).toHaveBeenCalledWith(lease, postId, "SENT");
    expect(store.recordThread).toHaveBeenCalledWith(lease, postId, "SENT");
    expect(store.finish).toHaveBeenCalledWith(lease, postId, "DELIVERED");
  });

  it.each([0, 1, 2])("does not resend after a timeout at POST %s", async (timeoutIndex) => {
    const { input, store } = fixture();
    const post = vi.fn(async () => {
      const attempt = post.mock.calls.length - 1;
      if (attempt === timeoutIndex) throw new DOMException("private timeout", "TimeoutError");
      return attempt === 0 ? Response.json({ id: channelId }) : new Response(null, { status: 201 });
    });
    expect(await deliverDevMmPoll({ ...input, post })).toEqual({
      code: "TIMEOUT",
      httpStatus: 0,
      retryAfterMs: 0,
    });
    expect(store.finish).toHaveBeenCalledWith(lease, postId, "AMBIGUOUS");
    expect(post).toHaveBeenCalledTimes(timeoutIndex + 1);
    expect(await deliverDevMmPoll({ ...input, post })).toEqual({
      code: "RATE_LIMITED",
      httpStatus: 0,
      retryAfterMs: 15_000,
    });
    expect(post).toHaveBeenCalledTimes(timeoutIndex + 1);
  });

  it("returns bounded 429 delay without retrying the POST", async () => {
    const { input, store } = fixture();
    const post = vi.fn(
      async () => new Response("private", { status: 429, headers: { "retry-after": "60" } }),
    );
    expect(await deliverDevMmPoll({ ...input, post })).toEqual({
      code: "RATE_LIMITED",
      httpStatus: 429,
      retryAfterMs: 60_000,
    });
    expect(post).toHaveBeenCalledOnce();
    expect(store.finish).toHaveBeenCalledWith(lease, postId, "AMBIGUOUS");
  });

  it("creates sensitive DM text only after the delivery reservation", async () => {
    const { input, store } = fixture();
    const text = vi.fn(async () => "private challenge");
    const post = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ id: channelId }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }));
    await deliverDevMmPoll({ ...input, text, post });
    expect(text).toHaveBeenCalledOnce();
    expect(store.reserveDm.mock.invocationCallOrder[0]).toBeLessThan(
      text.mock.invocationCallOrder[0]!,
    );
    expect(post.mock.calls[1]![1]).toMatchObject({ message: "private challenge" });
    expect(post.mock.calls[2]![1]).toMatchObject({ message: "ответил в личных сообщениях" });
    await deliverDevMmPoll({ ...input, text, post });
    expect(text).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledTimes(3);
  });
});

it.each(["success", "timeout", "rate"])(
  "public delivery makes only one attempt: %s",
  async (scenario) => {
    const { input, store } = fixture();
    const reservePublic = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    const publicDelivery = vi.fn(() => ({ claim: vi.fn(), close: vi.fn() }));
    const post = vi.fn(async () => {
      if (scenario === "timeout") throw new DOMException("timeout", "TimeoutError");
      return new Response(null, { status: scenario === "rate" ? 429 : 201 });
    });
    const args = {
      ...input,
      store: { ...store, reservePublic },
      authorization: { publicDelivery } as never,
      post,
    };
    const result = await deliverDevMmPublic(args);
    expect(result.code).toBe(
      scenario === "success" ? "DELIVERED" : scenario === "rate" ? "RATE_LIMITED" : "TIMEOUT",
    );
    expect(reservePublic.mock.invocationCallOrder[0]).toBeLessThan(
      post.mock.invocationCallOrder[0]!,
    );
    expect(store.finish).toHaveBeenCalledWith(
      lease,
      postId,
      scenario === "success" ? "DELIVERED" : "AMBIGUOUS",
    );
    await deliverDevMmPublic(args);
    expect(post).toHaveBeenCalledOnce();
    expect(store.reserveDm).not.toHaveBeenCalled();
  },
);
