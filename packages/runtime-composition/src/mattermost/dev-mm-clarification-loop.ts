import type { DataSource } from "typeorm";

import { type DevMmListFacts, parseDevMmListChatResponse } from "../hermes/dev-mm-chat.ts";
import { readDevMmClarificationReply } from "./dev-mm-clarification-reply.ts";
import { consumeDevMmClarification } from "./dev-mm-clarifications.ts";
import { answerDevMmLiveClarification } from "./dev-mm-live-clarification-answer.ts";
import { consumeDevMmLiveClarification } from "./dev-mm-live-clarifications.ts";
import type { DevMmPollAuthorization } from "./dev-mm-poll-authorization.ts";
import { deliverDevMmClarification } from "./dev-mm-poll-delivery.ts";
import { logDevMmPoll } from "./dev-mm-poll-diagnostics.ts";
import { answerDevMmPollRequest } from "./dev-mm-poll-requests.ts";
import type {
  DevMmPollClarification,
  DevMmPollLease,
  DevMmPollStore,
} from "./dev-mm-poll-store.ts";

export async function processDevMmClarification(input: {
  source: DataSource;
  env: Readonly<Record<string, string | undefined>>;
  store: DevMmPollStore;
  lease: DevMmPollLease;
  authorization: DevMmPollAuthorization;
  target: DevMmPollClarification;
  open: (
    target: DevMmPollClarification,
  ) => Promise<{ page: (page: number, perPage: number) => Promise<unknown>; close: () => void }>;
  post: (path: string, body: unknown) => Promise<Response>;
  chat?: (message: string, task: undefined, list: DevMmListFacts) => Promise<unknown>;
  readIdentity?: (target: { connectionId: string; externalEntityId: string }) => Promise<{ login: string; displayName: string | null } | null>;
  directContext?: boolean;
  clock?: () => number;
}): Promise<number> {
  const target = input.target;
  if (target.live && !input.readIdentity) return 0;
  let bindingId = target.bindingId;
  let replyPostId = target.replyPostId;
  if (target.state === "PENDING") {
    const reader = await input.open(target);
    try {
      const reply = await readDevMmClarificationReply({
        channelId: target.channelId,
        authorId: target.authorId,
        promptPostId: target.promptPostId,
        candidateCount: target.candidateBindingIds.length,
        fetchPage: async (page, perPage) => {
          await input.store.renew(input.lease);
          return await reader.page(page, perPage);
        },
      });
      if (reply.state !== "CHOICE") return 0;
      bindingId = target.candidateBindingIds[reply.candidateIndex] ?? null;
      replyPostId = reply.postId;
      if (!bindingId) return 0;
      const selected = target.live
        ? await consumeDevMmLiveClarification({
            ...target, source: input.source, env: input.env, bindingId, replyPostId,
            readIdentity: input.readIdentity!, renew: async () => { await input.store.renew(input.lease); },
          })
        : await input.source.transaction((manager) => consumeDevMmClarification(manager, input.env, {
          ...target,
          bindingId: bindingId!,
          replyPostId: replyPostId!,
        }));
      if (!selected) return 0;
    } finally {
      reader.close();
    }
  }
  if (!bindingId || !replyPostId) return 0;
  if (target.live) {
    const liveInput = {
      ...target, source: input.source, env: input.env, bindingId, replyPostId,
      readIdentity: input.readIdentity!, renew: async () => { await input.store.renew(input.lease); },
    };
    const text = await answerDevMmLiveClarification({ ...liveInput, responseState: "NOT_STARTED" });
    if (!text) return 0;
    const delivery = await deliverDevMmClarification({
      store: input.store, lease: input.lease, authorization: input.authorization,
      clarification: { ...target, bindingId, replyPostId, live: true }, text,
      beforeLiveSend: async () => (await answerDevMmLiveClarification({ ...liveInput, responseState: "IN_FLIGHT" })) === text,
      ...(input.directContext ? { directContext: true } : {}),
      post: input.post, ...(input.clock ? { clock: input.clock } : {}),
    });
    return delivery.retryAfterMs;
  }
  const answer = await input.source.transaction((manager) =>
    answerDevMmPollRequest(
      manager,
      input.env,
      target.authorId,
      "",
      {
        kind: "ASSIGNED_TASKS",
        target: "JIRA_BINDING",
        bindingId,
        count: target.kind === "ASSIGNED_COUNT",
      },
      target.principalId,
    ),
  );
  if (answer.state !== "ANSWER" || !answer.text) return 0;
  let text = answer.text;
  if (input.chat && answer.text.length <= 256 && !/[\r\n]/u.test(answer.text)) {
    const facts: DevMmListFacts = { lines: [answer.text], hasMore: false, scope: "ASSIGNED" };
    try {
      await input.store.renew(input.lease);
      text = parseDevMmListChatResponse(
        await input.chat("Ответь на вопрос о задачах выбранного исполнителя.", undefined, facts),
        facts,
      ).answer;
    } catch {
      text = answer.text;
    }
  }
  const delivery = await deliverDevMmClarification({
    store: input.store,
    lease: input.lease,
    authorization: input.authorization,
    clarification: { ...target, bindingId, replyPostId },
    text,
    verifiedText: answer.text,
    ...(input.directContext ? { directContext: true } : {}),
    post: input.post,
    ...(input.clock ? { clock: input.clock } : {}),
  });
  logDevMmPoll(
    delivery.code === "DELIVERED" ? "DELIVERED" : "FAILED",
    delivery.code === "DELIVERED" ? "OK" : delivery.code === "AMBIGUOUS" ? "OTHER" : delivery.code,
    delivery.httpStatus,
  );
  return delivery.retryAfterMs;
}
