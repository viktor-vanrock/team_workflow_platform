import { devMattermostBotUserId } from "./dev-mattermost-policy.ts";

const identifier = /^[a-z0-9]{26}$/u;
const pageSize = 50;
const maximumPages = 10;
const ordinalWords = [
  /перв(?:ый|ого|ому|ым|ом|ая|ой|ую|ое|ые|ых|ыми)/iu,
  /втор(?:ой|ого|ому|ым|ом|ая|ую|ое|ые|ых|ыми)/iu,
  /трет(?:ий|ьего|ьему|ьим|ьем|ья|ьей|ью|ье|ьи|ьих|ьими)/iu,
  /четв[её]рт(?:ый|ого|ому|ым|ом|ая|ой|ую|ое|ые|ых|ыми)/iu,
  /пят(?:ый|ого|ому|ым|ом|ая|ой|ую|ое|ые|ых|ыми)/iu,
  /шест(?:ой|ого|ому|ым|ом|ая|ую|ое|ые|ых|ыми)/iu,
  /седьм(?:ой|ого|ому|ым|ом|ая|ую|ое|ые|ых|ыми)/iu,
  /восьм(?:ой|ого|ому|ым|ом|ая|ую|ое|ые|ых|ыми)/iu,
  /девят(?:ый|ого|ому|ым|ом|ая|ой|ую|ое|ые|ых|ыми)/iu,
  /десят(?:ый|ого|ому|ым|ом|ая|ой|ую|ое|ые|ых|ыми)/iu,
];

function selectedOrdinal(message: string): number {
  const text = message.trim();
  if (/^(?:[1-9]|10)$/u.test(text)) return Number(text);
  if (text.length > 1000 || /(?<![\p{L}\p{N}])не(?![\p{L}\p{N}])/iu.test(text)) return 0;
  const words = text.match(/[\p{L}]+/gu) ?? [];
  const matches = words.flatMap((word) => ordinalWords.flatMap((pattern, index) =>
    new RegExp(`^(?:${pattern.source})$`, "iu").test(word) ? [index + 1] : [],
  ));
  return matches.length === 1 ? matches[0]! : 0;
}

type Post = {
  id: string;
  userId: string;
  type: string;
  message: string;
  rootId: string;
  deleted: boolean;
};

function parsePage(value: unknown, channelId: string): Post[] {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("DEV_MM_CLARIFICATION_PAGE_INVALID");
  const page = value as { order?: unknown; posts?: unknown };
  if (
    !Array.isArray(page.order) ||
    page.order.length > pageSize ||
    !page.posts ||
    typeof page.posts !== "object" ||
    Array.isArray(page.posts)
  )
    throw new Error("DEV_MM_CLARIFICATION_PAGE_INVALID");
  const posts = page.posts as Record<string, unknown>;
  return page.order.map((id: unknown) => {
    if (typeof id !== "string" || !identifier.test(id))
      throw new Error("DEV_MM_CLARIFICATION_PAGE_INVALID");
    const value = posts[id];
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("DEV_MM_CLARIFICATION_PAGE_INVALID");
    const post = value as Record<string, unknown>;
    if (
      post.id !== id ||
      post.channel_id !== channelId ||
      typeof post.user_id !== "string" ||
      (post.type === "" && !identifier.test(post.user_id)) ||
      typeof post.type !== "string" ||
      typeof post.message !== "string" ||
      post.message.length > 65_536 ||
      typeof post.root_id !== "string" ||
      (post.root_id !== "" && !identifier.test(post.root_id)) ||
      typeof post.delete_at !== "number" ||
      !Number.isSafeInteger(post.delete_at) ||
      post.delete_at < 0
    )
      throw new Error("DEV_MM_CLARIFICATION_PAGE_INVALID");
    return {
      id,
      userId: post.user_id,
      type: post.type,
      message: post.message,
      rootId: post.root_id,
      deleted: post.delete_at !== 0,
    };
  });
}

export async function readDevMmClarificationReply(input: {
  channelId: string;
  authorId: string;
  promptPostId: string;
  candidateCount: number;
  fetchPage: (page: number, perPage: number) => Promise<unknown>;
}): Promise<
  | { state: "WAIT" | "INVALID" | "PROMPT_MISSING" }
  | { state: "CHOICE"; postId: string; candidateIndex: number }
> {
  if (
    !identifier.test(input.channelId) ||
    !identifier.test(input.authorId) ||
    input.authorId === devMattermostBotUserId ||
    !identifier.test(input.promptPostId) ||
    !Number.isInteger(input.candidateCount) ||
    input.candidateCount < 2 ||
    input.candidateCount > 10
  )
    throw new Error("DEV_MM_CLARIFICATION_INPUT_INVALID");
  const seen = new Set<string>();
  const replies: Post[] = [];
  for (let pageNumber = 0; pageNumber < maximumPages; pageNumber += 1) {
    const posts = parsePage(await input.fetchPage(pageNumber, pageSize), input.channelId);
    for (const post of posts) {
      if (seen.has(post.id)) throw new Error("DEV_MM_CLARIFICATION_PAGE_INVALID");
      seen.add(post.id);
      if (post.id === input.promptPostId) {
        if (post.userId !== devMattermostBotUserId || post.type !== "" || post.deleted)
          return { state: "PROMPT_MISSING" };
        if (replies.length === 0) return { state: "WAIT" };
        const reply = replies[0]!;
        const choice = selectedOrdinal(reply.message);
        return choice > 0 && choice <= input.candidateCount
          ? { state: "CHOICE", postId: reply.id, candidateIndex: choice - 1 }
          : { state: "INVALID" };
      }
      if (
        post.type === "" &&
        !post.deleted &&
        post.userId === input.authorId &&
        post.rootId === input.promptPostId
      )
        replies.push(post);
    }
    if (posts.length < pageSize) break;
  }
  return { state: "PROMPT_MISSING" };
}
