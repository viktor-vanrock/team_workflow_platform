import type { DataSource } from "typeorm";

import type { DevMmTaskFacts } from "../hermes/dev-mm-chat.ts";
import type { DevMmDirectMessage, DevMmDirectPlan } from "../hermes/dev-mm-tool-plan.ts";
import { answerDevMmDirect } from "./dev-mm-direct-answer.ts";
import { readDevMmDirectContext } from "./dev-mm-direct-context.ts";
import { deliverDevMmDirect } from "./dev-mm-direct-delivery.ts";
import type { DevMmPollAuthorization } from "./dev-mm-poll-authorization.ts";
import type { DevMmDirectChannel, DevMmPollLease, DevMmPollStore } from "./dev-mm-poll-store.ts";

export async function processDevMmDirect(input: {
  source: DataSource;
  env: Readonly<Record<string, string | undefined>>;
  store: DevMmPollStore;
  lease: DevMmPollLease;
  item: DevMmDirectChannel & { postId: string };
  authorization: DevMmPollAuthorization;
  open: (target: DevMmDirectChannel) => Promise<{ page: (page: number, perPage: number) => Promise<unknown>; close: () => void }>;
  fetchPublicPage: (page: number, perPage: number) => Promise<unknown>;
  classify: (message: string) => Promise<unknown>;
  planDirect: (history: DevMmDirectMessage[]) => Promise<DevMmDirectPlan>;
  readIdentity: (target: { connectionId: string; externalEntityId: string }) => Promise<{ login: string; displayName: string | null } | null>;
  readTask?: (target: { connectionId: string; externalEntityId: string }) => Promise<DevMmTaskFacts>;
  post: (path: string, body: unknown) => Promise<Response>;
  clock?: () => number;
}): Promise<number> {
  const reader = await input.open(input.item);
  try {
    const readContext = async () => await readDevMmDirectContext({ ...input, fetchPage: reader.page });
    const context = await readContext();
    if (!context) {
      await input.store.finishDirect(input.lease, input.item, "SKIPPED");
      return 0;
    }
    const current = context.at(-1)!;
    const clarification = await input.store.directClarificationState(input.lease, input.item, current.rootId);
    if (clarification === "WAIT") {
      await input.store.deferDirect(input.lease, input.item);
      return 0;
    }
    if (clarification === "CONSUMED") {
      await input.store.finishDirect(input.lease, input.item, "SKIPPED");
      return 0;
    }
    const answerInput = { ...input, context };
    const answer = await answerDevMmDirect(answerInput);
    if (answer.state === "DENIED") {
      await input.store.finishDirect(input.lease, input.item, "SKIPPED");
      return 0;
    }
    const delivered = await deliverDevMmDirect({
      ...input,
      text: answer.text,
      ...(answer.origin ? { origin: answer.origin } : {}),
      beforeSend: async () => {
        const currentContext = await readContext();
        if (JSON.stringify(currentContext) !== JSON.stringify(context)) return false;
        if (await input.store.directClarificationState(input.lease, input.item, current.rootId) !== "NONE") return false;
        return JSON.stringify(await answerDevMmDirect({ ...answerInput, context: currentContext! })) === JSON.stringify(answer);
      },
    });
    if (delivered.code === "DENIED") await input.store.deferDirect(input.lease, input.item);
    return delivered.retryAfterMs;
  } finally {
    reader.close();
  }
}
