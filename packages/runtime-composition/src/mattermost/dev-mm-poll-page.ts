import { devMattermostBotUserId, devMattermostChannelId } from "./dev-mattermost-policy.ts";
import type { DevMmPollLease, DevMmPollStore } from "./dev-mm-poll-store.ts";

const identifier = /^[a-z0-9]{26}$/u;
const mention = /(?<![a-z0-9._-])@awp-bot(?![a-z0-9._-])/iu;
const pageSize = 50;
const maximumPages = 10;

type Post = {
  id: string;
  user_id: string;
  channel_id: string;
  type: string;
  message: string;
  delete_at: number;
};

function parsePage(value: unknown): Post[] {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("DEV_MM_POLL_RESPONSE_INVALID");
  const page = value as { order?: unknown; posts?: unknown };
  if (
    !Array.isArray(page.order) ||
    page.order.length > pageSize ||
    !page.posts ||
    typeof page.posts !== "object" ||
    Array.isArray(page.posts)
  )
    throw new Error("DEV_MM_POLL_RESPONSE_INVALID");
  const posts = page.posts as Record<string, unknown>;
  return page.order.map((id: unknown) => {
    if (typeof id !== "string" || !identifier.test(id))
      throw new Error("DEV_MM_POLL_RESPONSE_INVALID");
    const value = posts[id];
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("DEV_MM_POLL_RESPONSE_INVALID");
    const post = value as Record<string, unknown>;
    if (
      post.id !== id ||
      typeof post.user_id !== "string" ||
      (post.type === "" && !identifier.test(post.user_id)) ||
      post.channel_id !== devMattermostChannelId ||
      typeof post.type !== "string" ||
      typeof post.message !== "string" ||
      post.message.length > 65_536 ||
      typeof post.delete_at !== "number" ||
      !Number.isSafeInteger(post.delete_at)
    )
      throw new Error("DEV_MM_POLL_RESPONSE_INVALID");
    return post as Post;
  });
}

export async function readDevMmPollInput(input: {
  readonly postId: string;
  readonly authorId: string;
  readonly fetchPage: (page: number, perPage: number) => Promise<unknown>;
}): Promise<string | null> {
  if (!identifier.test(input.postId) || !identifier.test(input.authorId))
    throw new Error("DEV_MM_POLL_INPUT_INVALID");
  for (let pageNumber = 0; pageNumber < maximumPages; pageNumber += 1) {
    const posts = parsePage(await input.fetchPage(pageNumber, pageSize));
    const post = posts.find((candidate) => candidate.id === input.postId);
    if (post) {
      if (
        post.user_id !== input.authorId ||
        post.user_id === devMattermostBotUserId ||
        post.delete_at !== 0 ||
        post.type !== "" ||
        !mention.test(post.message)
      )
        return null;
      return post.message;
    }
    if (posts.length < pageSize) break;
  }
  return null;
}

export async function readDevMmPollPage(input: {
  readonly lease: DevMmPollLease;
  readonly store: Pick<DevMmPollStore, "initialize" | "accept" | "stopMissingAnchor">;
  readonly fetchPage: (page: number, perPage: number) => Promise<unknown>;
}): Promise<"INITIALIZED" | "EMPTY" | "ACCEPTED" | "ANCHOR_MISSING"> {
  const firstPage = parsePage(await input.fetchPage(0, pageSize));
  if (!input.lease.initialized) {
    await input.store.initialize(input.lease, firstPage[0]?.id ?? null);
    return "INITIALIZED";
  }
  const newest = firstPage[0]?.id;
  if (!newest) {
    if (input.lease.anchorPostId !== null) {
      await input.store.stopMissingAnchor(input.lease);
      return "ANCHOR_MISSING";
    }
    return "EMPTY";
  }
  const seen = new Set<string>();
  const accepted: { postId: string; authorId: string }[] = [];
  let reached = false;
  for (let pageNumber = 0; pageNumber < maximumPages; pageNumber += 1) {
    const posts =
      pageNumber === 0 ? firstPage : parsePage(await input.fetchPage(pageNumber, pageSize));
    for (const post of posts) {
      if (post.id === input.lease.anchorPostId) {
        reached = true;
        break;
      }
      if (seen.has(post.id)) continue;
      seen.add(post.id);
      if (
        post.delete_at === 0 &&
        post.type === "" &&
        post.user_id !== devMattermostBotUserId &&
        mention.test(post.message)
      )
        accepted.push({ postId: post.id, authorId: post.user_id });
    }
    if (reached) break;
    if (posts.length < pageSize) {
      reached = input.lease.anchorPostId === null;
      break;
    }
  }
  if (!reached) {
    await input.store.stopMissingAnchor(input.lease);
    return "ANCHOR_MISSING";
  }
  await input.store.accept(input.lease, input.lease.anchorPostId, newest, accepted.reverse());
  return "ACCEPTED";
}
