import { describe, expect, it, vi } from "vitest";

import { devMattermostBotUserId, devMattermostChannelId } from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import {
  deliverDevMmClarification,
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
  it("records a verified private preview before the public notification", async () => {
    const { input } = fixture();
    const botPostId = "d".repeat(26);
    const onDeliveredPrivatePost = vi.fn(async () => {});
    const post = vi.fn().mockResolvedValueOnce(Response.json({ id: channelId }))
      .mockResolvedValueOnce(Response.json({ id: botPostId, channel_id: channelId, user_id: devMattermostBotUserId,
        message: "answer", root_id: "", type: "", delete_at: 0 }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }));
    expect((await deliverDevMmPoll({ ...input, post, onDeliveredPrivatePost })).code).toBe("DELIVERED");
    expect(onDeliveredPrivatePost).toHaveBeenCalledExactlyOnceWith({ channelId, postId: botPostId, text: "answer" });
    expect(onDeliveredPrivatePost.mock.invocationCallOrder[0]).toBeLessThan(post.mock.invocationCallOrder[2]!);
  });

  it("does not record an unverified preview or retry after a recorder failure", async () => {
    const { input, store } = fixture();
    const onDeliveredPrivatePost = vi.fn(async () => { throw new Error("unavailable"); });
    const post = vi.fn().mockResolvedValueOnce(Response.json({ id: channelId }))
      .mockResolvedValueOnce(Response.json({ id: "d".repeat(26), channel_id: channelId, user_id: devMattermostBotUserId,
        message: "answer", root_id: "", type: "", delete_at: 0 }));
    expect((await deliverDevMmPoll({ ...input, post, onDeliveredPrivatePost })).code).toBe("OTHER");
    expect(post).toHaveBeenCalledTimes(2);
    expect(store.finish).toHaveBeenCalledWith(lease, postId, "AMBIGUOUS");
  });
  it("registers only a confirmed private bot post as dialogue origin", async () => {
    const { input, store } = fixture();
    const principalId = "11111111-1111-4111-8111-111111111111";
    const botPostId = "d".repeat(26);
    const registerDirectDelivery = vi.fn(async () => true);
    const post = vi.fn()
      .mockResolvedValueOnce(Response.json({ id: channelId }))
      .mockResolvedValueOnce(Response.json({ id: botPostId, channel_id: channelId, user_id: devMattermostBotUserId,
        message: "answer", root_id: "", type: "", delete_at: 0 }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }));
    expect((await deliverDevMmPoll({ ...input, store: { ...store, registerDirectDelivery }, post,
      directContextPrincipalId: principalId })).code).toBe("DELIVERED");
    expect(registerDirectDelivery).toHaveBeenCalledWith(lease, { channelId, authorId, principalId,
      anchorPostId: botPostId, botPostId, sourcePostId: postId });
    expect(registerDirectDelivery.mock.invocationCallOrder[0]).toBeLessThan(store.recordDm.mock.invocationCallOrder[0]!);
  });

  it("stores agent evidence with the private response origin", async () => {
    const { input, store } = fixture();
    const principalId = "11111111-1111-4111-8111-111111111111";
    const botPostId = "d".repeat(26);
    const evidence = { answer: "answer", reads: [] };
    const registerDirectDelivery = vi.fn(async () => true);
    const post = vi.fn().mockResolvedValueOnce(Response.json({ id: channelId }))
      .mockResolvedValueOnce(Response.json({ id: botPostId, channel_id: channelId, user_id: devMattermostBotUserId,
        message: "answer", root_id: "", type: "", delete_at: 0 }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }));
    expect((await deliverDevMmPoll({ ...input, store: { ...store, registerDirectDelivery }, post,
      directContextPrincipalId: principalId, agentEvidence: evidence })).code).toBe("DELIVERED");
    expect(registerDirectDelivery).toHaveBeenCalledWith(lease, expect.objectContaining({ evidence, botPostId }));
  });

  it("does not register a private post with mismatched authorship", async () => {
    const { input, store } = fixture();
    const registerDirectDelivery = vi.fn(async () => true);
    const post = vi.fn()
      .mockResolvedValueOnce(Response.json({ id: channelId }))
      .mockResolvedValueOnce(Response.json({ id: "d".repeat(26), channel_id: channelId, user_id: authorId,
        message: "answer", root_id: "", type: "", delete_at: 0 }));
    expect((await deliverDevMmPoll({ ...input, store: { ...store, registerDirectDelivery }, post,
      directContextPrincipalId: "11111111-1111-4111-8111-111111111111" })).code).toBe("OTHER");
    expect(registerDirectDelivery).not.toHaveBeenCalled();
    expect(store.finish).toHaveBeenCalledWith(lease, postId, "AMBIGUOUS");
  });
  it("does not send private data when the final live check fails", async () => {
    const { input, store } = fixture();
    const post = vi.fn().mockResolvedValueOnce(Response.json({ id: channelId }));
    await deliverDevMmPoll({ ...input, post, beforePrivateSend: async () => false });
    expect(post).toHaveBeenCalledOnce();
    expect(store.recordDm).not.toHaveBeenCalled();
  });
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

  it("posts a notification to the original root when the input is a thread reply", async () => {
    const { input, store } = fixture();
    const rootId = "d".repeat(26);
    const post = vi.fn().mockResolvedValueOnce(Response.json({ id: channelId }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }))
      .mockImplementationOnce(async (_path, body: { root_id: string }) =>
        new Response(null, { status: body.root_id === rootId ? 201 : 400 }));
    expect(await deliverDevMmPoll({ ...input, post, threadRootId: rootId, beforeThreadSend: async () => true }))
      .toMatchObject({ code: "DELIVERED" });
    expect(post.mock.calls[2]![1]).toMatchObject({ root_id: rootId });
    expect(store.finish).toHaveBeenCalledWith(lease, postId, "DELIVERED");
  });

  it("logs only the failed delivery stage and HTTP status", async () => {
    const { input } = fixture();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const post = vi.fn().mockResolvedValueOnce(Response.json({ id: channelId }))
        .mockResolvedValueOnce(new Response(null, { status: 201 }))
        .mockResolvedValueOnce(new Response("private response", { status: 400 }));
      expect(await deliverDevMmPoll({ ...input, post })).toMatchObject({ code: "HTTP_ERROR", httpStatus: 400 });
      expect(log).toHaveBeenCalledWith("DEV_MM_DELIVERY stage=THREAD httpStatus=400");
    } finally {
      log.mockRestore();
    }
  });

  it("does not post a thread notification if the source changed", async () => {
    const { input, store } = fixture();
    const post = vi.fn().mockResolvedValueOnce(Response.json({ id: channelId }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }));
    expect(await deliverDevMmPoll({ ...input, post, threadRootId: "d".repeat(26), beforeThreadSend: async () => false }))
      .toMatchObject({ code: "OTHER" });
    expect(post).toHaveBeenCalledTimes(2);
    expect(store.finish).toHaveBeenCalledWith(lease, postId, "AMBIGUOUS");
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
      retryAfterMs: 5_000,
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

  it("records a verified clarification prompt and DM delivery together", async () => {
    const { input, store } = fixture();
    const recordClarificationDm = vi.fn().mockResolvedValue(undefined);
    const promptPostId = "d".repeat(26);
    const post = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ id: channelId }))
      .mockResolvedValueOnce(
        Response.json(
          {
            id: promptPostId,
            user_id: devMattermostBotUserId,
            channel_id: channelId,
            message: "answer",
            root_id: "",
            type: "",
            delete_at: 0,
          },
          { status: 201 },
        ),
      )
      .mockResolvedValueOnce(new Response(null, { status: 201 }));
    const clarification = { id: "id", principalId: "principal" };
    expect(
      await deliverDevMmPoll({
        ...input,
        store: { ...store, recordClarificationDm },
        clarification,
        beforeClarificationSend: async () => true,
        post,
      }),
    ).toMatchObject({ code: "DELIVERED" });
    expect(recordClarificationDm).toHaveBeenCalledWith(lease, {
      postId,
      authorId,
      principalId: clarification.principalId,
      clarificationId: clarification.id,
      channelId,
      promptPostId,
    });
    expect(store.recordDm).not.toHaveBeenCalled();
  });

  it("does not activate a clarification after an invalid DM response", async () => {
    const { input, store } = fixture();
    const recordClarificationDm = vi.fn();
    const post = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ id: channelId }))
      .mockResolvedValueOnce(
        Response.json({ id: "d".repeat(26), user_id: authorId }, { status: 201 }),
      );
    expect(
      await deliverDevMmPoll({
        ...input,
        store: { ...store, recordClarificationDm },
        clarification: { id: "id", principalId: "principal" },
        beforeClarificationSend: async () => true,
        post,
      }),
    ).toMatchObject({ code: "OTHER" });
    expect(recordClarificationDm).not.toHaveBeenCalled();
    expect(store.finish).toHaveBeenCalledWith(lease, postId, "AMBIGUOUS");
    expect(post).toHaveBeenCalledTimes(2);
  });
});

it("rechecks live clarification facts before each network request", async () => {
  const target = { clarificationId: "id", principalId: "principal", authorId, channelId,
    promptPostId: "d".repeat(26), bindingId: "binding", replyPostId: "reply", live: true as const };
  const store = {
    renew: vi.fn(), reserveClarificationResponse: vi.fn().mockResolvedValue(true),
    clarificationResponseAllowed: vi.fn().mockResolvedValue(true), finishClarificationResponse: vi.fn(),
  };
  const authorization = { clarificationDelivery: () => ({ claim: vi.fn(), acceptDirectChannel: vi.fn(), close: vi.fn() }) } as never;
  const post = vi.fn().mockResolvedValueOnce(Response.json({ id: channelId }));
  const beforeLiveSend = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await deliverDevMmClarification({ store, lease, authorization, clarification: target, text: "answer", post, beforeLiveSend });
  expect(beforeLiveSend).toHaveBeenCalledTimes(2);
  expect(post).toHaveBeenCalledOnce();
  expect(store.finishClarificationResponse).toHaveBeenCalledWith(lease, "id", "UNKNOWN");
});

it("records the validated clarification answer for later private context", async () => {
  const target = { clarificationId: "id", principalId: "principal", authorId, channelId,
    promptPostId: "d".repeat(26), bindingId: "binding", replyPostId: "reply" };
  const store = { renew: vi.fn(), reserveClarificationResponse: vi.fn().mockResolvedValue(true),
    clarificationResponseAllowed: vi.fn().mockResolvedValue(true), finishClarificationResponse: vi.fn() };
  const authorization = { clarificationDelivery: () => ({ claim: vi.fn(), acceptDirectChannel: vi.fn(), close: vi.fn() }) } as never;
  const postId = "e".repeat(26);
  const post = vi.fn().mockResolvedValueOnce(Response.json({ id: channelId })).mockResolvedValueOnce(Response.json({
    id: postId, channel_id: channelId, user_id: devMattermostBotUserId, message: "answer",
    root_id: target.promptPostId, type: "", delete_at: 0,
  }));
  expect((await deliverDevMmClarification({ store, lease, authorization, clarification: target, text: "answer", post, directContext: true })).code).toBe("DELIVERED");
  expect(store.finishClarificationResponse).toHaveBeenCalledWith(lease, "id", "SENT", postId);
});

it("never retries a clarification answer after an ambiguous POST or revoked access", async () => {
  const target = {
    clarificationId: "id",
    principalId: "principal",
    authorId,
    channelId,
    promptPostId: "d".repeat(26),
    bindingId: "binding",
    replyPostId: "reply",
  };
  const store = {
    renew: vi.fn(),
    reserveClarificationResponse: vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false),
    clarificationResponseAllowed: vi.fn().mockResolvedValue(true),
    finishClarificationResponse: vi.fn(),
  };
  const gate = { claim: vi.fn(), acceptDirectChannel: vi.fn(), close: vi.fn() };
  const authorization = { clarificationDelivery: () => gate } as never;
  const post = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ id: channelId }))
    .mockRejectedValueOnce(new DOMException("timeout", "TimeoutError"));
  const args = { store, lease, authorization, clarification: target, text: "answer", post };
  expect(await deliverDevMmClarification(args)).toMatchObject({ code: "TIMEOUT" });
  expect(store.finishClarificationResponse).toHaveBeenCalledWith(lease, "id", "UNKNOWN");
  await deliverDevMmClarification(args);
  expect(post).toHaveBeenCalledTimes(2);
});

it("does not send a clarification after access changes", async () => {
  const target = {
    clarificationId: "id",
    principalId: "principal",
    authorId,
    channelId,
    promptPostId: "d".repeat(26),
    bindingId: "binding",
    replyPostId: "reply",
  };
  const store = {
    renew: vi.fn(),
    reserveClarificationResponse: vi.fn().mockResolvedValue(true),
    clarificationResponseAllowed: vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false),
    finishClarificationResponse: vi.fn(),
  };
  const authorization = {
    clarificationDelivery: () => ({ claim: vi.fn(), acceptDirectChannel: vi.fn(), close: vi.fn() }),
  } as never;
  const post = vi.fn().mockResolvedValueOnce(Response.json({ id: channelId }));
  await deliverDevMmClarification({
    store,
    lease,
    authorization,
    clarification: target,
    text: "answer",
    post,
  });
  expect(post).toHaveBeenCalledOnce();
  expect(store.finishClarificationResponse).toHaveBeenCalledWith(lease, "id", "UNKNOWN");
});

it("checks the authoritative fact even when Hermes adds a response introduction", async () => {
  const target = {
    clarificationId: "id",
    principalId: "principal",
    authorId,
    channelId,
    promptPostId: "d".repeat(26),
    bindingId: "binding",
    replyPostId: "reply",
  };
  const store = {
    renew: vi.fn(),
    reserveClarificationResponse: vi.fn().mockResolvedValue(true),
    clarificationResponseAllowed: vi.fn().mockResolvedValue(true),
    finishClarificationResponse: vi.fn(),
  };
  const authorization = {
    clarificationDelivery: () => ({ claim: vi.fn(), acceptDirectChannel: vi.fn(), close: vi.fn() }),
  } as never;
  const post = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ id: channelId }))
    .mockResolvedValueOnce(new Response(null, { status: 201 }));
  const input = {
    store,
    lease,
    authorization,
    clarification: target,
    verifiedText: "Найдено задач: 3",
    text: "Вот результат:\nНайдено задач: 3",
    post,
  };
  expect(await deliverDevMmClarification(input)).toMatchObject({ code: "DELIVERED" });
  expect(store.clarificationResponseAllowed).toHaveBeenCalledWith(
    lease,
    target,
    "Найдено задач: 3",
  );
  await expect(deliverDevMmClarification({ ...input, text: "Найдено задач: 4" })).rejects.toThrow();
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

it("sends public replies to the verified thread root", async () => {
  const { input, store } = fixture();
  const threadRootId = "d".repeat(26);
  const publicDelivery = vi.fn(() => ({ claim: vi.fn(), close: vi.fn() }));
  const post = vi.fn(async () => new Response(null, { status: 201 }));
  await deliverDevMmPublic({ ...input, store: { ...store, reservePublic: vi.fn(async () => true) },
    authorization: { publicDelivery } as never, threadRootId, beforeThreadSend: async () => true, post });
  expect(publicDelivery).toHaveBeenCalledWith(postId, "answer", threadRootId);
  expect(post).toHaveBeenCalledWith("/api/v4/posts", expect.objectContaining({ root_id: threadRootId }));
});

it("records only a verified public preview and never retries an uncertain send", async () => {
  const { input, store } = fixture();
  const previewId = "e".repeat(26);
  const threadRootId = "d".repeat(26);
  const delivered = vi.fn(async () => {});
  const args = { ...input, store: { ...store, reservePublic: vi.fn(async () => true) },
    authorization: { publicDelivery: () => ({ claim: () => {}, close: () => {} }) } as never,
    threadRootId, onDeliveredThreadPost: delivered };
  const created = { id: previewId, channel_id: devMattermostChannelId, root_id: threadRootId,
    user_id: devMattermostBotUserId, message: "answer", type: "", delete_at: 0, edit_at: 0 };
  expect((await deliverDevMmPublic({ ...args, post: async () => Response.json(created) })).code).toBe("DELIVERED");
  expect(delivered).toHaveBeenCalledWith({ channelId: devMattermostChannelId, postId: previewId, text: "answer" });
  delivered.mockClear();
  expect((await deliverDevMmPublic({ ...args, post: async () => Response.json({ ...created, root_id: postId }) })).code).toBe("OTHER");
  expect(delivered).not.toHaveBeenCalled();
  expect(store.finish).toHaveBeenLastCalledWith(lease, postId, "AMBIGUOUS");
});
