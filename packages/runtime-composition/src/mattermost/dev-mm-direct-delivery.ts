import type { DataSource } from "typeorm";

import { devMattermostBotUserId } from "./dev-mattermost-policy.ts";
import { isDevMmDirectDeliveryActive } from "./dev-mm-direct-authority.ts";
import type { DevMmPollAuthorization } from "./dev-mm-poll-authorization.ts";
import { devMmPollRetryAfter } from "./dev-mm-poll-http.ts";
import type { DevMmAgentEvidence, DevMmDirectChannel, DevMmDirectOrigin, DevMmPollLease, DevMmPollStore } from "./dev-mm-poll-store.ts";

export async function deliverDevMmDirect(input: {
  source: DataSource;
  env: Readonly<Record<string, string | undefined>>;
  store: Pick<DevMmPollStore, "renew" | "reserveDirectDelivery" | "finishDirect">;
  lease: DevMmPollLease;
  authorization: DevMmPollAuthorization;
  item: DevMmDirectChannel & { postId: string };
  text: string;
  origin?: DevMmDirectOrigin;
  agentEvidence?: DevMmAgentEvidence;
  beforeSend: () => Promise<boolean>;
  onDeliveredPost?: (post: { channelId: string; postId: string; text: string }) => Promise<void>;
  post: (path: string, body: unknown) => Promise<Response>;
  clock?: () => number;
}): Promise<{ code: "DELIVERED" | "DENIED" | "AMBIGUOUS"; retryAfterMs: number }> {
  const gate = input.authorization.directDelivery(input.item.authorId, input.item.channelId, input.text);
  let reserved = false;
  let retryAfterMs = 0;
  try {
    await input.store.renew(input.lease);
    reserved = await input.store.reserveDirectDelivery(input.lease, input.item);
    if (!reserved) return { code: "DENIED", retryAfterMs: 0 };
    const send = async (path: string, body: unknown): Promise<unknown> => {
      await input.store.renew(input.lease);
      const allowed = async () => await input.source.transaction((manager) => isDevMmDirectDeliveryActive(manager, input.env, {
        ...input.item, fence: input.lease.fence,
      }));
      if (!(await allowed()) || !(await input.beforeSend()) || !(await allowed()))
        throw new Error("DEV_MM_DIRECT_ACCESS_DENIED");
      gate.claim("POST", path, body);
      const response = await input.post(path, body);
      if (!response.ok) {
        if (response.status === 429)
          retryAfterMs = devMmPollRetryAfter(response.headers.get("retry-after"), (input.clock ?? Date.now)());
        await response.body?.cancel();
        throw new Error("DEV_MM_DIRECT_POST_FAILED");
      }
      return await response.json() as unknown;
    };
    const channel = await send("/api/v4/channels/direct", [devMattermostBotUserId, input.item.authorId]);
    gate.acceptDirectChannel(channel);
    const value = await send("/api/v4/posts", { channel_id: input.item.channelId, message: input.text });
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("DEV_MM_DIRECT_DELIVERY_INVALID");
    const post = value as Record<string, unknown>;
    if (typeof post.id !== "string" || !/^[a-z0-9]{26}$/u.test(post.id) ||
      post.channel_id !== input.item.channelId || post.user_id !== devMattermostBotUserId ||
      post.message !== input.text || post.root_id !== "" || post.type !== "" || post.delete_at !== 0)
      throw new Error("DEV_MM_DIRECT_DELIVERY_INVALID");
    if (input.onDeliveredPost) await input.onDeliveredPost({ channelId: input.item.channelId, postId: post.id, text: input.text });
    await input.store.finishDirect(input.lease, input.item, "SENT", input.origin
      ? { botPostId: post.id, ...input.origin, ...(input.agentEvidence ? { evidence: input.agentEvidence } : {}) } : undefined);
    return { code: "DELIVERED", retryAfterMs: 0 };
  } catch {
    if (reserved) await input.store.finishDirect(input.lease, input.item, "UNKNOWN");
    return { code: "AMBIGUOUS", retryAfterMs };
  } finally {
    gate.close();
  }
}
