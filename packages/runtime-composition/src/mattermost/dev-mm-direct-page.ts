import { createHash } from "node:crypto";

import { devMattermostBotUserId } from "./dev-mattermost-policy.ts";

const identifier = /^[a-z0-9]{26}$/u;
const pageSize = 50;
const maximumPages = 10;

type DirectPost = {
  id: string;
  authorId: string;
  message: string;
  rootId: string;
  deleted: boolean;
  edited: boolean;
  type: string;
};

function parsePage(value: unknown, channelId: string, authorId: string): DirectPost[] {
  const invalid = () => new Error("DEV_MM_DIRECT_PAGE_INVALID");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const page = value as { order?: unknown; posts?: unknown };
  if (!Array.isArray(page.order) || page.order.length > pageSize || !page.posts ||
    typeof page.posts !== "object" || Array.isArray(page.posts)) throw invalid();
  const posts = page.posts as Record<string, unknown>;
  return page.order.map((id: unknown) => {
    if (typeof id !== "string" || !identifier.test(id)) throw invalid();
    const value = posts[id];
    if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
    const post = value as Record<string, unknown>;
    if (post.id !== id || post.channel_id !== channelId || typeof post.user_id !== "string" ||
      typeof post.type !== "string" || typeof post.message !== "string" || post.message.length > 65_536 ||
      typeof post.root_id !== "string" || (post.root_id !== "" && !identifier.test(post.root_id)) ||
      typeof post.delete_at !== "number" || !Number.isSafeInteger(post.delete_at) || post.delete_at < 0 ||
      typeof post.edit_at !== "number" || !Number.isSafeInteger(post.edit_at) || post.edit_at < 0 ||
      (post.type === "" && post.user_id !== authorId && post.user_id !== devMattermostBotUserId)) throw invalid();
    return { id, authorId: post.user_id, message: post.message, rootId: post.root_id,
      deleted: post.delete_at !== 0, edited: post.edit_at !== 0, type: post.type };
  });
}

export async function readDevMmDirectPage(input: {
  channelId: string;
  authorId: string;
  anchorPostId: string | null;
  initialized: boolean;
  fetchPage: (page: number, perPage: number) => Promise<unknown>;
}): Promise<
  | { state: "INITIALIZED"; anchorPostId: string | null }
  | { state: "ANCHOR_MISSING" }
  | { state: "ACCEPTED"; anchorPostId: string | null; postIds: string[] }
> {
  if (!identifier.test(input.channelId) || !identifier.test(input.authorId) ||
    input.authorId === devMattermostBotUserId ||
    (input.anchorPostId !== null && !identifier.test(input.anchorPostId)))
    throw new Error("DEV_MM_DIRECT_INPUT_INVALID");
  const seen = new Set<string>();
  const accepted: string[] = [];
  let newest: string | null = null;
  for (let number = 0; number < maximumPages; number += 1) {
    const posts = parsePage(await input.fetchPage(number, pageSize), input.channelId, input.authorId);
    if (number === 0) {
      newest = posts[0]?.id ?? null;
      if (!input.initialized) return { state: "INITIALIZED", anchorPostId: newest };
    }
    for (const post of posts) {
      if (seen.has(post.id)) throw new Error("DEV_MM_DIRECT_PAGE_INVALID");
      seen.add(post.id);
      if (post.id === input.anchorPostId)
        return { state: "ACCEPTED", anchorPostId: newest, postIds: accepted.reverse() };
      if (post.type === "" && post.authorId === input.authorId && !post.deleted && !post.edited)
        accepted.push(post.id);
    }
    if (posts.length < pageSize) {
      return input.anchorPostId === null
        ? { state: "ACCEPTED", anchorPostId: newest, postIds: accepted.reverse() }
        : { state: "ANCHOR_MISSING" };
    }
  }
  return { state: "ANCHOR_MISSING" };
}

export async function readDevMmDirectHistory(input: {
  channelId: string;
  authorId: string;
  postId: string;
  fetchPage: (page: number, perPage: number) => Promise<unknown>;
}): Promise<{ postId: string; role: "USER" | "BOT"; message: string; rootId: string }[] | null> {
  if (!identifier.test(input.channelId) || !identifier.test(input.authorId) ||
    input.authorId === devMattermostBotUserId || !identifier.test(input.postId))
    throw new Error("DEV_MM_DIRECT_INPUT_INVALID");
  const seen = new Set<string>();
  const history: { postId: string; role: "USER" | "BOT"; message: string; rootId: string }[] = [];
  let found = false;
  for (let number = 0; number < maximumPages && history.length < 50; number += 1) {
    const posts = parsePage(await input.fetchPage(number, pageSize), input.channelId, input.authorId);
    for (const post of posts) {
      if (seen.has(post.id)) throw new Error("DEV_MM_DIRECT_PAGE_INVALID");
      seen.add(post.id);
      if (!found) {
        if (post.id !== input.postId) continue;
        if (post.authorId !== input.authorId || post.type !== "" || post.deleted || post.edited ||
          !post.message.trim() || post.message.length > 2000) return null;
        found = true;
      }
      if (post.type === "" && !post.deleted && !post.edited && post.message.trim() &&
        post.message.length <= (post.authorId === devMattermostBotUserId ? 4000 : 2000)) {
        history.push({ postId: post.id, role: post.authorId === input.authorId ? "USER" : "BOT", message: post.message, rootId: post.rootId });
        if (history.length === 50) break;
      }
    }
    if (posts.length < pageSize) break;
  }
  return found ? history.reverse() : null;
}

export async function readDevMmDirectBotPosts(input: {
  channelId: string;
  authorId: string;
  fetchPage: (page: number, perPage: number) => Promise<unknown>;
}): Promise<{ postId: string; message: string }[]> {
  if (!identifier.test(input.channelId) || !identifier.test(input.authorId) || input.authorId === devMattermostBotUserId)
    throw new Error("DEV_MM_DIRECT_INPUT_INVALID");
  const seen = new Set<string>();
  const result: { postId: string; message: string }[] = [];
  const posts = parsePage(await input.fetchPage(0, pageSize), input.channelId, input.authorId);
  for (const post of posts) {
    if (seen.has(post.id)) throw new Error("DEV_MM_DIRECT_PAGE_INVALID");
    seen.add(post.id);
    if (post.authorId === devMattermostBotUserId && post.type === "" && !post.deleted && !post.edited &&
      post.message.trim() && post.message.length <= 2000)
      result.push({ postId: post.id, message: post.message });
  }
  return result.reverse();
}

export async function verifyDevMmDirectPreview(input: {
  channelId: string;
  authorId: string;
  previewPostId: string;
  previewDigest: string;
  fetchPage: (page: number, perPage: number) => Promise<unknown>;
}): Promise<boolean> {
  if (!identifier.test(input.channelId) || !identifier.test(input.authorId) ||
    input.authorId === devMattermostBotUserId || !identifier.test(input.previewPostId) ||
    !/^[a-f0-9]{64}$/u.test(input.previewDigest)) throw new Error("DEV_MM_DIRECT_INPUT_INVALID");
  const seen = new Set<string>();
  for (let number = 0; number < maximumPages; number += 1) {
    const posts = parsePage(await input.fetchPage(number, pageSize), input.channelId, input.authorId);
    for (const post of posts) {
      if (seen.has(post.id)) throw new Error("DEV_MM_DIRECT_PAGE_INVALID");
      seen.add(post.id);
      if (post.id === input.previewPostId) {
        return post.authorId === devMattermostBotUserId && post.type === "" && !post.deleted && !post.edited &&
          createHash("sha256").update(post.message).digest("hex") === input.previewDigest;
      }
    }
    if (posts.length < pageSize) return false;
  }
  return false;
}

export async function verifyDevMmDirectConfirmation(input: {
  channelId: string;
  authorId: string;
  previewPostId: string;
  previewDigest: string;
  confirmationPostId: string;
  fetchPage: (page: number, perPage: number) => Promise<unknown>;
  interpret: (input: { preview: string; reply: string }) => Promise<"CONFIRM" | "OTHER">;
  propagateErrors?: boolean;
}): Promise<boolean> {
  if (!identifier.test(input.channelId) || !identifier.test(input.authorId) ||
    input.authorId === devMattermostBotUserId || !identifier.test(input.previewPostId) ||
    !identifier.test(input.confirmationPostId) || input.previewPostId === input.confirmationPostId ||
    !/^[a-f0-9]{64}$/u.test(input.previewDigest)) throw new Error("DEV_MM_DIRECT_INPUT_INVALID");
  const readPair = async (): Promise<{ preview: string; reply: string } | null> => {
    const seen = new Set<string>();
    let reply: string | undefined;
    for (let number = 0; number < maximumPages; number += 1) {
      const posts = parsePage(await input.fetchPage(number, pageSize), input.channelId, input.authorId);
      for (const post of posts) {
        if (seen.has(post.id)) throw new Error("DEV_MM_DIRECT_PAGE_INVALID");
        seen.add(post.id);
        if (post.id === input.confirmationPostId) {
          if (post.authorId !== input.authorId || post.type !== "" || post.deleted || post.edited ||
            !post.message.trim() || post.message.length > 2000) return null;
          reply = post.message;
        } else if (reply !== undefined && post.id === input.previewPostId) {
          if (post.authorId !== devMattermostBotUserId || post.type !== "" || post.deleted || post.edited ||
            createHash("sha256").update(post.message).digest("hex") !== input.previewDigest) return null;
          return { preview: post.message, reply };
        } else if (reply !== undefined && post.type === "") {
          return null;
        } else if (post.id === input.previewPostId) {
          return null;
        }
      }
      if (posts.length < pageSize) return null;
    }
    return null;
  };
  const pair = await readPair();
  if (!pair) return false;
  try {
    if (await input.interpret(pair) !== "CONFIRM") return false;
    const current = await readPair();
    return current !== null && current.preview === pair.preview && current.reply === pair.reply;
  } catch (error) {
    if (input.propagateErrors) throw error;
    return false;
  }
}

export async function readDevMmDirectPreviousBotPost(input: {
  channelId: string;
  authorId: string;
  postId: string;
  fetchPage: (page: number, perPage: number) => Promise<unknown>;
}): Promise<string | null> {
  if (!identifier.test(input.channelId) || !identifier.test(input.authorId) ||
    input.authorId === devMattermostBotUserId || !identifier.test(input.postId))
    throw new Error("DEV_MM_DIRECT_INPUT_INVALID");
  const seen = new Set<string>();
  let found = false;
  for (let number = 0; number < maximumPages; number += 1) {
    const posts = parsePage(await input.fetchPage(number, pageSize), input.channelId, input.authorId);
    for (const post of posts) {
      if (seen.has(post.id)) throw new Error("DEV_MM_DIRECT_PAGE_INVALID");
      seen.add(post.id);
      if (!found && post.id === input.postId) {
        if (post.authorId !== input.authorId || post.type !== "" || post.deleted || post.edited ||
          !post.message.trim()) return null;
        found = true;
      } else if (found && post.type === "") {
        return post.authorId === devMattermostBotUserId && !post.deleted && !post.edited ? post.id : null;
      }
    }
    if (posts.length < pageSize) return null;
  }
  return null;
}
