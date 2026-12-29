import { devMattermostBotUserId, devMattermostChannelId } from "./dev-mattermost-policy.ts";
import type { DevMmAssignResult, DevMmAssignResultStore } from "./dev-mm-assign-result-store.ts";
import type { DevMmPollAuthorization } from "./dev-mm-poll-authorization.ts";
import { readDevMmPollVerifiedSource } from "./dev-mm-poll-page.ts";
import type { DevMmPollLease, DevMmPollStore } from "./dev-mm-poll-store.ts";

export async function deliverDevMmAssignResult(input: {
  store: Pick<DevMmAssignResultStore, "check">;
  poll: Pick<DevMmPollStore, "renew">;
  lease: DevMmPollLease;
  result: DevMmAssignResult;
  authorization: DevMmPollAuthorization;
  post: (path: string, body: unknown) => Promise<Response>;
  fetchPage: (page: number, perPage: number) => Promise<unknown>;
}): Promise<"DELIVERED" | "SKIPPED" | "UNKNOWN"> {
  const text =
    input.result.state === "APPLIED"
      ? `Исполнитель задачи ${input.result.issueKey} изменён.`
      : input.result.state === "NOT_SENT"
        ? `Исполнитель задачи ${input.result.issueKey} не изменён. Попробуйте ещё раз.`
        : `Не удалось подтвердить изменение исполнителя задачи ${input.result.issueKey}. Проверьте задачу в Jira перед повторной попыткой.`;
  let reserved = false;
  let gate: ReturnType<DevMmPollAuthorization["publicDelivery"]> | undefined;
  try {
    const source = await readDevMmPollVerifiedSource({
      postId: input.result.sourcePostId,
      authorId: input.result.authorId,
      fetchPage: input.fetchPage,
      allowUnmentioned: true,
    });
    if (
      !source ||
      (source.rootId || source.postId) !== input.result.rootId ||
      input.result.channelId !== devMattermostChannelId
    )
      return "SKIPPED";
    gate = input.authorization.publicDelivery(source.postId, text, input.result.rootId);
    await input.poll.renew(input.lease);
    if (!(await input.store.check(input.lease, input.result, false))) return "SKIPPED";
    reserved = await input.store.check(input.lease, input.result, true);
    if (!reserved) return "SKIPPED";
    await input.poll.renew(input.lease);
    const current = await readDevMmPollVerifiedSource({
      postId: input.result.sourcePostId,
      authorId: input.result.authorId,
      fetchPage: input.fetchPage,
      allowUnmentioned: true,
    });
    if (
      JSON.stringify(source) !== JSON.stringify(current) ||
      !(await input.store.check(input.lease, input.result, false))
    )
      return "UNKNOWN";
    const body = {
      channel_id: devMattermostChannelId,
      root_id: input.result.rootId,
      message: text,
    };
    gate.claim("POST", "/api/v4/posts", body);
    const response = await input.post("/api/v4/posts", body);
    if (!response.ok) {
      await response.body?.cancel();
      return "UNKNOWN";
    }
    const value: unknown = await response.json();
    if (!value || typeof value !== "object" || Array.isArray(value)) return "UNKNOWN";
    const post = value as Record<string, unknown>;
    return typeof post.id === "string" &&
      /^[a-z0-9]{26}$/u.test(post.id) &&
      post.channel_id === devMattermostChannelId &&
      post.root_id === input.result.rootId &&
      post.user_id === devMattermostBotUserId &&
      post.message === text &&
      post.type === "" &&
      post.delete_at === 0
      ? "DELIVERED"
      : "UNKNOWN";
  } catch {
    return reserved ? "UNKNOWN" : "SKIPPED";
  } finally {
    gate?.close();
  }
}
