import { parseDevMmListChatResponse } from "../hermes/dev-mm-chat.ts";
import { devMattermostBotUserId, devMattermostChannelId } from "./dev-mattermost-policy.ts";
import {
  type DevMmPollAuthorization,
  devMmPollThreadMessage,
} from "./dev-mm-poll-authorization.ts";
import { devMmPollRetryAfter } from "./dev-mm-poll-http.ts";
import { devMmPollIntervalMs } from "./dev-mm-poll-policy.ts";
import type { DevMmAgentEvidence, DevMmPollLease, DevMmPollStore } from "./dev-mm-poll-store.ts";

function logDeliveryHttpFailure(stage: "DIRECT" | "DM" | "THREAD", status: number): void {
  if (Number.isInteger(status) && status >= 400 && status <= 599)
    console.log(`DEV_MM_DELIVERY stage=${stage} httpStatus=${status}`);
}

export type DevMmPollDeliveryResult = Readonly<{
  code: "DELIVERED" | "RATE_LIMITED" | "HTTP_ERROR" | "TIMEOUT" | "OTHER" | "AMBIGUOUS";
  httpStatus: number;
  retryAfterMs: number;
}>;

export async function deliverDevMmClarification(input: {
  store: Pick<
    DevMmPollStore,
    | "renew"
    | "reserveClarificationResponse"
    | "finishClarificationResponse"
    | "clarificationResponseAllowed"
  >;
  lease: DevMmPollLease;
  authorization: DevMmPollAuthorization;
  clarification: {
    clarificationId: string;
    principalId: string;
    authorId: string;
    channelId: string;
    promptPostId: string;
    bindingId: string;
    replyPostId: string;
    live?: true;
  };
  text: string;
  verifiedText?: string;
  beforeLiveSend?: () => Promise<boolean>;
  directContext?: boolean;
  post: (path: string, body: unknown) => Promise<Response>;
  clock?: () => number;
}): Promise<DevMmPollDeliveryResult> {
  const target = input.clarification;
  if (input.verifiedText !== undefined && input.verifiedText !== input.text) {
    const checked = parseDevMmListChatResponse(
      { answer: input.text },
      {
        lines: [input.verifiedText],
        hasMore: false,
        scope: "ASSIGNED",
      },
    );
    if (checked.answer !== input.text) throw new Error("DEV_MM_CLARIFICATION_INPUT_INVALID");
  }
  const gate = input.authorization.clarificationDelivery(
    target.authorId,
    target.channelId,
    target.promptPostId,
    input.text,
  );
  await input.store.renew(input.lease);
  if (!(await input.store.reserveClarificationResponse(input.lease, target))) {
    gate.close();
    return { code: "OTHER", httpStatus: 0, retryAfterMs: 0 };
  }
  let status = 0;
  let retryAfterMs = 0;
  try {
    const send = async (path: string, body: unknown) => {
      await input.store.renew(input.lease);
      if (
        !(await input.store.clarificationResponseAllowed(
          input.lease,
          target,
          input.verifiedText ?? input.text,
        ))
      )
        throw new Error("DEV_MM_CLARIFICATION_ACCESS_DENIED");
      if (target.live && (!input.beforeLiveSend || !(await input.beforeLiveSend())))
        throw new Error("DEV_MM_CLARIFICATION_ACCESS_DENIED");
      gate.claim("POST", path, body);
      status = 0;
      const response = await input.post(path, body);
      status = response.status;
      if (!response.ok) {
        if (status === 429)
          retryAfterMs = devMmPollRetryAfter(
            response.headers.get("retry-after"),
            (input.clock ?? Date.now)(),
          );
        await response.body?.cancel();
        throw new Error("DEV_MM_CLARIFICATION_POST_FAILED");
      }
      return response;
    };
    const direct = await send("/api/v4/channels/direct", [devMattermostBotUserId, target.authorId]);
    gate.acceptDirectChannel(await direct.json());
    const sent = await send("/api/v4/posts", {
      channel_id: target.channelId,
      root_id: target.promptPostId,
      message: input.text,
    });
    let directBotPostId: string | undefined;
    if (input.directContext) {
      const value: unknown = await sent.json();
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("DEV_MM_DIRECT_DELIVERY_INVALID");
      const created = value as Record<string, unknown>;
      if (typeof created.id !== "string" || !/^[a-z0-9]{26}$/u.test(created.id) ||
        created.channel_id !== target.channelId || created.user_id !== devMattermostBotUserId ||
        created.message !== input.text || created.root_id !== target.promptPostId || created.type !== "" || created.delete_at !== 0)
        throw new Error("DEV_MM_DIRECT_DELIVERY_INVALID");
      directBotPostId = created.id;
    } else await sent.body?.cancel();
    if (directBotPostId) await input.store.finishClarificationResponse(input.lease, target.clarificationId, "SENT", directBotPostId);
    else await input.store.finishClarificationResponse(input.lease, target.clarificationId, "SENT");
    return { code: "DELIVERED", httpStatus: status, retryAfterMs: 0 };
  } catch (error) {
    await input.store.finishClarificationResponse(input.lease, target.clarificationId, "UNKNOWN");
    const timeout =
      error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return {
      code:
        status === 429
          ? "RATE_LIMITED"
          : status >= 400
            ? "HTTP_ERROR"
            : timeout
              ? "TIMEOUT"
              : "OTHER",
      httpStatus: status,
      retryAfterMs,
    };
  } finally {
    gate.close();
  }
}

export async function deliverDevMmPublic(input: {
  readonly store: Pick<
    DevMmPollStore,
    "reservePublic" | "recordThread" | "renew" | "finish" | "defer"
  >;
  readonly lease: DevMmPollLease;
  readonly authorization: DevMmPollAuthorization;
  readonly postId: string;
  readonly threadRootId?: string;
  readonly text: string;
  readonly beforeThreadSend?: () => Promise<boolean>;
  readonly onDeliveredThreadPost?: (post: { channelId: string; postId: string; text: string }) => Promise<void>;
  readonly post: (path: string, body: unknown) => Promise<Response>;
  readonly clock?: () => number;
}): Promise<DevMmPollDeliveryResult> {
  const gate = input.authorization.publicDelivery(input.postId, input.text, input.threadRootId);
  await input.store.renew(input.lease);
  if (!(await input.store.reservePublic(input.lease, input.postId))) {
    gate.close();
    await input.store.defer(input.lease, input.postId);
    return { code: "RATE_LIMITED", httpStatus: 0, retryAfterMs: devMmPollIntervalMs };
  }
  let status = 0;
  let retryAfterMs = 0;
  try {
    await input.store.renew(input.lease);
    if (input.beforeThreadSend && !(await input.beforeThreadSend())) throw new Error("DEV_MM_POLL_DELIVERY_INVALID");
    const body = { channel_id: devMattermostChannelId, root_id: input.threadRootId ?? input.postId, message: input.text };
    gate.claim("POST", "/api/v4/posts", body);
    const response = await input.post("/api/v4/posts", body);
    status = response.status;
    if (status === 429)
      retryAfterMs = devMmPollRetryAfter(
        response.headers.get("retry-after"),
        (input.clock ?? Date.now)(),
      );
    if (!response.ok) {
      await response.body?.cancel();
      logDeliveryHttpFailure("THREAD", status);
      throw new Error("DEV_MM_POLL_POST_FAILED");
    }
    if (input.onDeliveredThreadPost) {
      const value: unknown = await response.json();
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("DEV_MM_POLL_DELIVERY_INVALID");
      const created = value as Record<string, unknown>;
      if (typeof created.id !== "string" || !/^[a-z0-9]{26}$/u.test(created.id) ||
        created.channel_id !== devMattermostChannelId || created.root_id !== (input.threadRootId ?? input.postId) ||
        created.user_id !== devMattermostBotUserId || created.message !== input.text || created.type !== "" ||
        created.delete_at !== 0 || created.edit_at !== 0) throw new Error("DEV_MM_POLL_DELIVERY_INVALID");
      await input.onDeliveredThreadPost({ channelId: devMattermostChannelId, postId: created.id, text: input.text });
    } else await response.body?.cancel();
    await input.store.recordThread(input.lease, input.postId, "SENT");
    await input.store.finish(input.lease, input.postId, "DELIVERED");
    return { code: "DELIVERED", httpStatus: status, retryAfterMs: 0 };
  } catch (error) {
    await input.store.finish(input.lease, input.postId, "AMBIGUOUS");
    const timeout =
      error instanceof Error &&
      (error.name === "TimeoutError" ||
        error.name === "AbortError" ||
        ("category" in error && error.category === "TIMEOUT"));
    return {
      code:
        status === 429
          ? "RATE_LIMITED"
          : status >= 400
            ? "HTTP_ERROR"
            : timeout
              ? "TIMEOUT"
              : "OTHER",
      httpStatus: status,
      retryAfterMs,
    };
  } finally {
    gate.close();
  }
}

export async function deliverDevMmPoll(input: {
  readonly store: Pick<
    DevMmPollStore,
    "reserveDm" | "recordDm" | "reserveThread" | "recordThread" | "renew" | "finish" | "defer"
  > &
    Partial<Pick<DevMmPollStore, "recordClarificationDm" | "registerDirectDelivery">>;
  readonly lease: DevMmPollLease;
  readonly authorization: DevMmPollAuthorization;
  readonly postId: string;
  readonly threadRootId?: string;
  readonly authorId: string;
  readonly text: string | (() => Promise<string>);
  readonly bound: boolean;
  readonly directContextPrincipalId?: string;
  readonly agentEvidence?: DevMmAgentEvidence;
  readonly clarification?: { readonly id: string; readonly principalId: string };
  readonly beforeClarificationSend?: () => Promise<boolean>;
  readonly beforePrivateSend?: () => Promise<boolean>;
  readonly onDeliveredPrivatePost?: (post: { channelId: string; postId: string; text: string }) => Promise<void>;
  readonly beforeThreadSend?: () => Promise<boolean>;
  readonly post: (path: string, body: unknown) => Promise<Response>;
  readonly clock?: () => number;
}): Promise<DevMmPollDeliveryResult> {
  const result = (
    code: DevMmPollDeliveryResult["code"],
    httpStatus = 0,
    retryAfterMs = 0,
  ): DevMmPollDeliveryResult => ({ code, httpStatus, retryAfterMs });
  let gate =
    typeof input.text === "string"
      ? input.authorization.delivery(input.postId, input.authorId, input.text, input.threadRootId)
      : undefined;
  await input.store.renew(input.lease);
  if (!(await input.store.reserveDm(input.lease, input.postId, input.bound))) {
    await input.store.defer(input.lease, input.postId);
    gate?.close();
    return result("RATE_LIMITED", 0, devMmPollIntervalMs);
  }
  let status = 0;
  let retry = 0;
  try {
    const text = typeof input.text === "string" ? input.text : await input.text();
    gate ??= input.authorization.delivery(input.postId, input.authorId, text, input.threadRootId);
    const send = async (stage: "DIRECT" | "DM" | "THREAD", path: string, body: unknown): Promise<Response | null> => {
      await input.store.renew(input.lease);
      gate!.claim("POST", path, body);
      status = 0;
      const response = await input.post(path, body);
      status = response.status;
      if (!response.ok) {
        logDeliveryHttpFailure(stage, status);
        if (status === 429)
          retry = devMmPollRetryAfter(
            response.headers.get("retry-after"),
            (input.clock ?? Date.now)(),
          );
        await response.body?.cancel();
        return null;
      }
      return response;
    };
    const direct = await send("DIRECT", "/api/v4/channels/direct", [devMattermostBotUserId, input.authorId]);
    if (!direct) throw new Error("DEV_MM_POLL_POST_FAILED");
    const channel: unknown = await direct.json();
    gate.acceptDirectChannel(channel);
    if (
      input.clarification &&
      (!input.beforeClarificationSend || !(await input.beforeClarificationSend()))
    )
      throw new Error("DEV_MM_CLARIFICATION_DELIVERY_INVALID");
    if (input.beforePrivateSend && !(await input.beforePrivateSend()))
      throw new Error("DEV_MM_POLL_DELIVERY_INVALID");
    const dm = await send("DM", "/api/v4/posts", {
      channel_id: (channel as { id: string }).id,
      message: text,
    });
    if (!dm) throw new Error("DEV_MM_POLL_POST_FAILED");
    if (input.clarification || input.directContextPrincipalId || input.onDeliveredPrivatePost) {
      if (!input.bound || (input.clarification && !input.store.recordClarificationDm) ||
        (input.directContextPrincipalId && !input.store.registerDirectDelivery))
        throw new Error("DEV_MM_CLARIFICATION_DELIVERY_INVALID");
      const value: unknown = await dm.json();
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error("DEV_MM_CLARIFICATION_DELIVERY_INVALID");
      const created = value as Record<string, unknown>;
      if (
        typeof created.id !== "string" ||
        !/^[a-z0-9]{26}$/u.test(created.id) ||
        created.channel_id !== (channel as { id: string }).id ||
        created.user_id !== devMattermostBotUserId ||
        created.message !== text ||
        created.root_id !== "" ||
        created.type !== "" ||
        created.delete_at !== 0
      )
        throw new Error("DEV_MM_CLARIFICATION_DELIVERY_INVALID");
      if (input.onDeliveredPrivatePost) await input.onDeliveredPrivatePost({
        channelId: (channel as { id: string }).id, postId: created.id, text,
      });
      if (input.clarification) {
        await input.store.recordClarificationDm!(input.lease, {
          postId: input.postId,
          authorId: input.authorId,
          principalId: input.clarification.principalId,
          clarificationId: input.clarification.id,
          channelId: (channel as { id: string }).id,
          promptPostId: created.id,
        });
      }
      if (input.directContextPrincipalId) {
        if (input.clarification && input.clarification.principalId !== input.directContextPrincipalId)
          throw new Error("DEV_MM_DIRECT_DELIVERY_INVALID");
        const recorded = await input.store.registerDirectDelivery!(input.lease, {
          channelId: (channel as { id: string }).id,
          authorId: input.authorId,
          principalId: input.directContextPrincipalId,
          anchorPostId: created.id,
          botPostId: created.id,
          sourcePostId: input.postId,
          ...(input.agentEvidence ? { evidence: input.agentEvidence } : {}),
        });
        if (!recorded) throw new Error("DEV_MM_DIRECT_DELIVERY_INVALID");
      }
      if (!input.clarification) await input.store.recordDm(input.lease, input.postId, "SENT");
    } else {
      await dm.body?.cancel();
      await input.store.recordDm(input.lease, input.postId, "SENT");
    }
    gate.confirmDm();
    if (!(await input.store.reserveThread(input.lease, input.postId)))
      throw new Error("DEV_MM_POLL_STATE_CONFLICT");
    if (input.beforeThreadSend && !(await input.beforeThreadSend())) throw new Error("DEV_MM_POLL_DELIVERY_INVALID");
    const thread = await send("THREAD", "/api/v4/posts", {
      channel_id: devMattermostChannelId,
      root_id: input.threadRootId ?? input.postId,
      message: devMmPollThreadMessage,
    });
    if (!thread) throw new Error("DEV_MM_POLL_POST_FAILED");
    await thread.body?.cancel();
    await input.store.recordThread(input.lease, input.postId, "SENT");
    await input.store.finish(input.lease, input.postId, "DELIVERED");
    return result("DELIVERED", status);
  } catch (error) {
    await input.store.finish(input.lease, input.postId, "AMBIGUOUS");
    const timeout =
      error instanceof Error &&
      (error.name === "TimeoutError" ||
        error.name === "AbortError" ||
        ("category" in error && error.category === "TIMEOUT"));
    return result(
      status === 429
        ? "RATE_LIMITED"
        : status >= 400
          ? "HTTP_ERROR"
          : timeout
            ? "TIMEOUT"
            : "OTHER",
      status,
      retry,
    );
  } finally {
    gate?.close();
  }
}
