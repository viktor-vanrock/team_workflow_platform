import { devMattermostBotUserId, devMattermostChannelId } from "./dev-mattermost-policy.ts";
import type { DevMmPollAuthorization } from "./dev-mm-poll-authorization.ts";
import { readDevMmPollVerifiedSource } from "./dev-mm-poll-page.ts";
import type { DevMmCreateResult, DevMmPollLease, DevMmPollStore } from "./dev-mm-poll-store.ts";

export async function deliverDevMmCreateResult(input: {
  store: Pick<DevMmPollStore, "renew" | "checkCreateResult">;
  lease: DevMmPollLease;
  result: DevMmCreateResult;
  authorization: DevMmPollAuthorization;
  post: (path: string, body: unknown) => Promise<Response>;
  fetchPublicPage?: (page: number, perPage: number) => Promise<unknown>;
}): Promise<"DELIVERED" | "SKIPPED" | "UNKNOWN"> {
  const text = input.result.state === "CREATED"
    ? `Задача создана: ${input.result.issueKey}.`
    : input.result.state === "NOT_SENT"
      ? "Задача не была отправлена в Jira. Попробуйте создать её заново."
      : "Не удалось подтвердить результат создания задачи в Jira. Не создавайте её повторно, пока не проверите результат.";
  if (input.result.channelId === devMattermostChannelId) {
    if (!input.fetchPublicPage || !input.result.sourcePostId) return "SKIPPED";
    let reserved = false;
    let gate: ReturnType<DevMmPollAuthorization["publicDelivery"]> | undefined;
    try {
      const source = await readDevMmPollVerifiedSource({ postId: input.result.sourcePostId,
        authorId: input.result.authorId, fetchPage: input.fetchPublicPage, allowUnmentioned: true });
      if (!source) return "SKIPPED";
      const rootId = source.rootId || source.postId;
      gate = input.authorization.publicDelivery(source.postId, text, rootId);
      await input.store.renew(input.lease);
      if (!(await input.store.checkCreateResult(input.lease, input.result, false))) return "SKIPPED";
      reserved = await input.store.checkCreateResult(input.lease, input.result, true);
      if (!reserved) return "SKIPPED";
      await input.store.renew(input.lease);
      const current = await readDevMmPollVerifiedSource({ postId: input.result.sourcePostId,
        authorId: input.result.authorId, fetchPage: input.fetchPublicPage, allowUnmentioned: true });
      if (JSON.stringify(source) !== JSON.stringify(current) ||
        !(await input.store.checkCreateResult(input.lease, input.result, false))) return "UNKNOWN";
      const body = { channel_id: devMattermostChannelId, root_id: rootId, message: text };
      gate.claim("POST", "/api/v4/posts", body);
      const response = await input.post("/api/v4/posts", body);
      if (!response.ok) { await response.body?.cancel(); return "UNKNOWN"; }
      const value: unknown = await response.json();
      if (!value || typeof value !== "object" || Array.isArray(value)) return "UNKNOWN";
      const post = value as Record<string, unknown>;
      return typeof post.id === "string" && /^[a-z0-9]{26}$/u.test(post.id) && post.channel_id === devMattermostChannelId &&
        post.root_id === rootId && post.user_id === devMattermostBotUserId && post.message === text && post.type === "" && post.delete_at === 0
        ? "DELIVERED" : "UNKNOWN";
    } catch { return reserved ? "UNKNOWN" : "SKIPPED"; }
    finally { gate?.close(); }
  }
  const gate = input.authorization.directDelivery(input.result.authorId, input.result.channelId, text);
  let reserved = false;
  try {
    await input.store.renew(input.lease);
    if (!(await input.store.checkCreateResult(input.lease, input.result, false))) return "SKIPPED";
    const body = [devMattermostBotUserId, input.result.authorId];
    gate.claim("POST", "/api/v4/channels/direct", body);
    const channel = await input.post("/api/v4/channels/direct", body);
    if (!channel.ok) { await channel.body?.cancel(); return "SKIPPED"; }
    gate.acceptDirectChannel(await channel.json());
    await input.store.renew(input.lease);
    reserved = await input.store.checkCreateResult(input.lease, input.result, true);
    if (!reserved) return "SKIPPED";
    await input.store.renew(input.lease);
    if (!(await input.store.checkCreateResult(input.lease, input.result, false))) return "UNKNOWN";
    const post = { channel_id: input.result.channelId, message: text };
    gate.claim("POST", "/api/v4/posts", post);
    const response = await input.post("/api/v4/posts", post);
    if (!response.ok) { await response.body?.cancel(); return "UNKNOWN"; }
    const value: unknown = await response.json();
    if (!value || typeof value !== "object" || Array.isArray(value)) return "UNKNOWN";
    const delivered = value as Record<string, unknown>;
    return typeof delivered.id === "string" && /^[a-z0-9]{26}$/u.test(delivered.id) &&
      delivered.channel_id === input.result.channelId && delivered.user_id === devMattermostBotUserId &&
      delivered.message === text && delivered.root_id === "" && delivered.type === "" && delivered.delete_at === 0
      ? "DELIVERED" : "UNKNOWN";
  } catch {
    return reserved ? "UNKNOWN" : "SKIPPED";
  } finally {
    gate.close();
  }
}
