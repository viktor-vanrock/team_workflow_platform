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
  readonly allowUnmentioned?: boolean;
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
        (!input.allowUnmentioned && !mention.test(post.message))
      )
        return null;
      return post.message;
    }
    if (posts.length < pageSize) break;
  }
  return null;
}

export async function readDevMmPollDeliveryRoot(input: {
  readonly postId: string;
  readonly authorId: string;
  readonly message: string;
  readonly allowUnmentioned?: boolean;
  readonly fetchPage: (page: number, perPage: number) => Promise<unknown>;
}): Promise<string | null> {
  if (!identifier.test(input.postId) || !identifier.test(input.authorId))
    throw new Error("DEV_MM_POLL_INPUT_INVALID");
  for (let pageNumber = 0; pageNumber < maximumPages; pageNumber += 1) {
    const posts = parsePage(await input.fetchPage(pageNumber, pageSize));
    const post = posts.find((candidate) => candidate.id === input.postId) as (Post & { root_id?: unknown }) | undefined;
    if (post) {
      if (post.user_id !== input.authorId || post.user_id === devMattermostBotUserId || post.delete_at !== 0 ||
        post.type !== "" || post.message !== input.message || (!input.allowUnmentioned && !mention.test(post.message)) ||
        typeof post.root_id !== "string" || (post.root_id !== "" &&
          (!identifier.test(post.root_id) || post.root_id === post.id))) return null;
      return post.root_id || post.id;
    }
    if (posts.length < pageSize) break;
  }
  return null;
}

export async function readDevMmPollVerifiedSource(input: {
  readonly postId: string;
  readonly authorId: string;
  readonly allowUnmentioned?: boolean;
  readonly fetchPage: (page: number, perPage: number) => Promise<unknown>;
}): Promise<{ postId: string; message: string; rootId: string } | null> {
  if (!identifier.test(input.postId) || !identifier.test(input.authorId))
    throw new Error("DEV_MM_POLL_INPUT_INVALID");
  for (let pageNumber = 0; pageNumber < maximumPages; pageNumber += 1) {
    const posts = parsePage(await input.fetchPage(pageNumber, pageSize));
    const post = posts.find((candidate) => candidate.id === input.postId) as (Post & { root_id?: unknown; edit_at?: unknown }) | undefined;
    if (post) {
      if (post.user_id !== input.authorId || post.user_id === devMattermostBotUserId || post.delete_at !== 0 ||
        post.type !== "" || post.edit_at !== 0 || (!input.allowUnmentioned && !mention.test(post.message)) || typeof post.root_id !== "string" ||
        (post.root_id !== "" && (!identifier.test(post.root_id) || post.root_id === post.id))) return null;
      return { postId: post.id, message: post.message, rootId: post.root_id };
    }
    if (posts.length < pageSize) break;
  }
  return null;
}

export async function readDevMmPollThreadRoot(input: {
  readonly postId: string;
  readonly authorId: string;
  readonly message: string;
  readonly fetchPage: (page: number, perPage: number) => Promise<unknown>;
}): Promise<{ postId: string; message: string } | null> {
  if (!identifier.test(input.postId) || !identifier.test(input.authorId))
    throw new Error("DEV_MM_POLL_INPUT_INVALID");
  let rootId: string | undefined;
  const seen = new Map<string, Post>();
  for (let pageNumber = 0; pageNumber < maximumPages; pageNumber += 1) {
    const posts = parsePage(await input.fetchPage(pageNumber, pageSize));
    for (const post of posts) {
      seen.set(post.id, post);
      if (post.id !== input.postId) continue;
      const reply = post as Post & { root_id?: unknown };
      if (reply.user_id !== input.authorId || reply.delete_at !== 0 || reply.type !== "" ||
          reply.message !== input.message || !mention.test(reply.message) ||
          typeof reply.root_id !== "string" || !identifier.test(reply.root_id) || reply.root_id === input.postId)
        return null;
      rootId = reply.root_id;
    }
    const root = rootId ? seen.get(rootId) as (Post & { root_id?: unknown; edit_at?: unknown }) | undefined : undefined;
    if (root) {
      if (root.user_id !== input.authorId || root.user_id === devMattermostBotUserId || root.delete_at !== 0 ||
          root.type !== "" || root.root_id !== "" || root.edit_at !== 0 || !mention.test(root.message))
        return null;
      return { postId: root.id, message: root.message };
    }
    if (posts.length < pageSize) break;
  }
  return null;
}

export async function isDevMmPollThreadRootAvailable(input: {
  readonly rootId: string;
  readonly fetchPage: (page: number, perPage: number) => Promise<unknown>;
}): Promise<boolean> {
  if (!identifier.test(input.rootId)) throw new Error("DEV_MM_POLL_INPUT_INVALID");
  for (let pageNumber = 0; pageNumber < maximumPages; pageNumber++) {
    const posts = parsePage(await input.fetchPage(pageNumber, pageSize));
    const root = posts.find((candidate) => candidate.id === input.rootId) as (Post & { root_id?: unknown; edit_at?: unknown }) | undefined;
    if (root) return root.type === "" && root.delete_at === 0 && root.edit_at === 0 && root.root_id === "";
    if (posts.length < pageSize) return false;
  }
  return false;
}

export async function readDevMmPollThreadHistory(input: {
  readonly postId: string;
  readonly rootId: string;
  readonly authorId: string;
  readonly allowUnmentioned?: boolean;
  readonly fetchPage: (page: number, perPage: number) => Promise<unknown>;
}): Promise<{ postId: string; message: string }[]> {
  if (!identifier.test(input.postId) || !identifier.test(input.rootId) || !identifier.test(input.authorId))
    throw new Error("DEV_MM_POLL_INPUT_INVALID");
  const messages: { postId: string; message: string }[] = [];
  const seen = new Set<string>();
  let foundReply = false;
  let foundRoot = false;
  for (let pageNumber = 0; pageNumber < maximumPages && !foundRoot; pageNumber += 1) {
    const posts = parsePage(await input.fetchPage(pageNumber, pageSize));
    for (const post of posts) {
      if (seen.has(post.id)) throw new Error("DEV_MM_POLL_RESPONSE_INVALID");
      seen.add(post.id);
      if (post.id === input.postId) {
        foundReply = true;
        continue;
      }
      if (!foundReply) continue;
      if (post.id === input.rootId) {
        foundRoot = true;
        break;
      }
      const reply = post as Post & { root_id?: unknown; edit_at?: unknown };
      if (reply.user_id === input.authorId && reply.root_id === input.rootId && reply.type === "" &&
          reply.delete_at === 0 && reply.edit_at === 0 && (input.allowUnmentioned || mention.test(reply.message)) &&
          reply.message.length <= (input.allowUnmentioned ? 4000 : 1000) && messages.length < 48)
        messages.push({ postId: reply.id, message: reply.message });
    }
    if (posts.length < pageSize) break;
  }
  return foundReply && foundRoot ? messages.reverse() : [];
}

export async function readDevMmPollThreadPublicDialogue(input: {
  readonly postId: string;
  readonly rootId: string;
  readonly authorId: string;
  readonly fetchPage: (page: number, perPage: number) => Promise<unknown>;
}): Promise<{ postId: string; role: "USER" | "BOT"; message: string }[]> {
  if (!identifier.test(input.postId) || !identifier.test(input.rootId) || !identifier.test(input.authorId))
    throw new Error("DEV_MM_POLL_INPUT_INVALID");
  const messages: { postId: string; role: "USER" | "BOT"; message: string }[] = [];
  const seen = new Set<string>();
  let foundReply = false;
  let foundRoot = false;
  for (let pageNumber = 0; pageNumber < maximumPages && !foundRoot; pageNumber += 1) {
    const posts = parsePage(await input.fetchPage(pageNumber, pageSize));
    for (const post of posts) {
      if (seen.has(post.id)) throw new Error("DEV_MM_POLL_RESPONSE_INVALID");
      seen.add(post.id);
      if (post.id === input.postId) { foundReply = true; continue; }
      if (!foundReply) continue;
      if (post.id === input.rootId) { foundRoot = true; break; }
      const reply = post as Post & { root_id?: unknown; edit_at?: unknown };
      if (reply.root_id !== input.rootId || reply.type !== "" || reply.delete_at !== 0 ||
        reply.edit_at !== 0 || !reply.message.trim() || reply.message.length > 1000 || messages.length >= 48) continue;
      if (reply.user_id === input.authorId && mention.test(reply.message))
        messages.push({ postId: reply.id, role: "USER", message: reply.message });
      else if (reply.user_id === devMattermostBotUserId)
        messages.push({ postId: reply.id, role: "BOT", message: reply.message });
    }
    if (posts.length < pageSize) break;
  }
  return foundReply && foundRoot ? messages.reverse() : [];
}

export async function readDevMmPollPage(input: {
  readonly lease: DevMmPollLease;
  readonly store: Pick<DevMmPollStore, "initialize" | "accept" | "stopMissingAnchor">;
  readonly fetchPage: (page: number, perPage: number) => Promise<unknown>;
  readonly acceptThreadReply?: (post: { postId: string; authorId: string; rootId: string }) => Promise<boolean>;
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
        (mention.test(post.message) || (input.acceptThreadReply &&
          typeof (post as Post & { root_id?: unknown }).root_id === "string" &&
          identifier.test((post as Post & { root_id: string }).root_id) &&
          await input.acceptThreadReply({ postId: post.id, authorId: post.user_id,
            rootId: (post as Post & { root_id: string }).root_id })))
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
