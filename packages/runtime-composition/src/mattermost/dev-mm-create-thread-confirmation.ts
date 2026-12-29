import { createHash } from "node:crypto";

import { devMattermostBotUserId } from "./dev-mattermost-policy.ts";

const identifier = /^[a-z0-9]{26}$/u;

export async function readDevMmCreateThreadPreview(input: {
  channelId: string;
  rootId: string;
  previewPostId: string;
  previewDigest: string;
  fetchPage: (page: number, perPage: number) => Promise<unknown>;
}): Promise<string | null> {
  if (![input.channelId, input.rootId, input.previewPostId].every((value) => identifier.test(value)) ||
    !/^[a-f0-9]{64}$/u.test(input.previewDigest)) throw new Error("DEV_MM_CREATE_THREAD_INPUT_INVALID");
  const seen = new Set<string>();
  for (let number = 0; number < 10; number++) {
    const value = await input.fetchPage(number, 50);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("DEV_MM_CREATE_THREAD_PAGE_INVALID");
    const page = value as { order?: unknown; posts?: unknown };
    if (!Array.isArray(page.order) || page.order.length > 50 || !page.posts || typeof page.posts !== "object" || Array.isArray(page.posts))
      throw new Error("DEV_MM_CREATE_THREAD_PAGE_INVALID");
    const posts = page.posts as Record<string, unknown>;
    for (const id of page.order) {
      if (typeof id !== "string" || !identifier.test(id) || seen.has(id)) throw new Error("DEV_MM_CREATE_THREAD_PAGE_INVALID");
      seen.add(id);
      const value = posts[id];
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("DEV_MM_CREATE_THREAD_PAGE_INVALID");
      const post = value as Record<string, unknown>;
      if (post.id !== id || post.channel_id !== input.channelId) throw new Error("DEV_MM_CREATE_THREAD_PAGE_INVALID");
      if (id === input.previewPostId)
        return post.root_id === input.rootId && post.user_id === devMattermostBotUserId && post.type === "" &&
          post.delete_at === 0 && post.edit_at === 0 && typeof post.message === "string" &&
          createHash("sha256").update(post.message).digest("hex") === input.previewDigest ? post.message : null;
    }
    if (page.order.length < 50) return null;
  }
  return null;
}

export async function verifyDevMmCreateThreadPreview(input: Parameters<typeof readDevMmCreateThreadPreview>[0]): Promise<boolean> {
  return (await readDevMmCreateThreadPreview(input)) !== null;
}

export async function findDevMmCreateThreadPreview(input: {
  channelId: string;
  rootId: string;
  authorId: string;
  postId: string;
  fetchPage: (page: number, perPage: number) => Promise<unknown>;
  findPresented: (channelId: string, postId: string) => Promise<{ id: string; preview: string } | null>;
}): Promise<{ id: string; preview: string; postId: string } | null> {
  if (![input.channelId, input.rootId, input.authorId, input.postId].every((value) => identifier.test(value)) ||
    input.authorId === devMattermostBotUserId) throw new Error("DEV_MM_CREATE_THREAD_INPUT_INVALID");
  let found = false;
  const seen = new Set<string>();
  for (let number = 0; number < 10; number++) {
    const value = await input.fetchPage(number, 50);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("DEV_MM_CREATE_THREAD_PAGE_INVALID");
    const page = value as { order?: unknown; posts?: unknown };
    if (!Array.isArray(page.order) || page.order.length > 50 || !page.posts || typeof page.posts !== "object" || Array.isArray(page.posts))
      throw new Error("DEV_MM_CREATE_THREAD_PAGE_INVALID");
    const posts = page.posts as Record<string, unknown>;
    for (const id of page.order) {
      if (typeof id !== "string" || !identifier.test(id) || seen.has(id)) throw new Error("DEV_MM_CREATE_THREAD_PAGE_INVALID");
      seen.add(id);
      const value = posts[id];
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("DEV_MM_CREATE_THREAD_PAGE_INVALID");
      const post = value as Record<string, unknown>;
      if (post.id !== id || post.channel_id !== input.channelId || typeof post.user_id !== "string" ||
        typeof post.root_id !== "string" || typeof post.message !== "string" || typeof post.type !== "string" ||
        !Number.isSafeInteger(post.delete_at) || !Number.isSafeInteger(post.edit_at)) throw new Error("DEV_MM_CREATE_THREAD_PAGE_INVALID");
      if (id === input.postId) {
        if (found || post.root_id !== input.rootId || post.user_id !== input.authorId || post.type !== "" ||
          post.delete_at !== 0 || post.edit_at !== 0 || !post.message.trim() || post.message.length > 2000) return null;
        found = true;
      } else if (found && post.root_id === input.rootId && post.type === "") {
        if (post.user_id === input.authorId) return null;
        if (post.user_id === devMattermostBotUserId && post.delete_at === 0 && post.edit_at === 0) {
          const draft = await input.findPresented(input.channelId, id);
          if (draft) return { ...draft, postId: id };
        }
      }
    }
    if (page.order.length < 50) return null;
  }
  return null;
}

export async function verifyDevMmCreateThreadConfirmation(input: {
  channelId: string;
  rootId: string;
  authorId: string;
  previewPostId: string;
  previewDigest: string;
  confirmationPostId: string;
  fetchPage: (page: number, perPage: number) => Promise<unknown>;
  interpret: (input: { preview: string; reply: string }) => Promise<"CONFIRM" | "OTHER">;
}): Promise<boolean> {
  if (![input.channelId, input.rootId, input.authorId, input.previewPostId, input.confirmationPostId].every((value) => identifier.test(value)) ||
    input.authorId === devMattermostBotUserId || input.previewPostId === input.confirmationPostId ||
    !/^[a-f0-9]{64}$/u.test(input.previewDigest)) throw new Error("DEV_MM_CREATE_THREAD_INPUT_INVALID");

  const readPair = async (): Promise<{ preview: string; reply: string } | null> => {
    const seen = new Set<string>();
    let reply: string | undefined;
    let interveningParticipant = false;
    for (let number = 0; number < 10; number++) {
      const value = await input.fetchPage(number, 50);
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("DEV_MM_CREATE_THREAD_PAGE_INVALID");
      const page = value as { order?: unknown; posts?: unknown };
      if (!Array.isArray(page.order) || page.order.length > 50 || !page.posts || typeof page.posts !== "object" || Array.isArray(page.posts))
        throw new Error("DEV_MM_CREATE_THREAD_PAGE_INVALID");
      const posts = page.posts as Record<string, unknown>;
      for (const id of page.order) {
        if (typeof id !== "string" || !identifier.test(id) || seen.has(id)) throw new Error("DEV_MM_CREATE_THREAD_PAGE_INVALID");
        seen.add(id);
        const value = posts[id];
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("DEV_MM_CREATE_THREAD_PAGE_INVALID");
        const post = value as Record<string, unknown>;
        if (post.id !== id || post.channel_id !== input.channelId || typeof post.user_id !== "string" ||
          typeof post.root_id !== "string" || typeof post.message !== "string" || typeof post.type !== "string" ||
          !Number.isSafeInteger(post.delete_at) || !Number.isSafeInteger(post.edit_at)) throw new Error("DEV_MM_CREATE_THREAD_PAGE_INVALID");
        if (id === input.confirmationPostId) {
          if (post.root_id !== input.rootId || post.user_id !== input.authorId || post.type !== "" || post.delete_at !== 0 ||
            post.edit_at !== 0 || !post.message.trim() || post.message.length > 2000) return null;
          reply = post.message;
        } else if (id === input.previewPostId) {
          if (reply === undefined || post.root_id !== input.rootId || post.user_id !== devMattermostBotUserId || post.type !== "" ||
            post.delete_at !== 0 || post.edit_at !== 0 || createHash("sha256").update(post.message).digest("hex") !== input.previewDigest) return null;
          if (interveningParticipant && !/(?<![a-z0-9._-])@awp-bot(?![a-z0-9._-])/iu.test(reply) &&
            !/(?:задач|jira|тикет)/iu.test(reply)) return null;
          return { preview: post.message, reply };
        } else if (reply !== undefined && post.root_id === input.rootId && post.user_id === input.authorId && post.type === "") return null;
        else if (reply !== undefined && post.root_id === input.rootId && post.user_id !== devMattermostBotUserId &&
          post.user_id !== input.authorId && post.type === "" && post.delete_at === 0) interveningParticipant = true;
      }
      if (page.order.length < 50) return null;
    }
    return null;
  };
  const pair = await readPair();
  if (!pair || await input.interpret(pair) !== "CONFIRM") return false;
  const current = await readPair();
  return current !== null && current.preview === pair.preview && current.reply === pair.reply;
}
