import type { openDevMmClarificationHttp } from "./dev-mm-clarification-http.ts";
import { readDevMmDirectBotPosts } from "./dev-mm-direct-page.ts";
import type { DevMmPollLease, DevMmPollStore } from "./dev-mm-poll-store.ts";

export async function readDevMmThreadPrivateReplies(input: {
  store: Pick<DevMmPollStore, "directChannelForAuthor" | "renew" | "resolveDirectOrigin" | "isDirectClarificationPrompt">;
  lease: DevMmPollLease;
  authorId: string;
  principalId: string;
  sourcePostIds: readonly string[];
  open: (target: { authorId: string; principalId: string; channelId: string }) => ReturnType<typeof openDevMmClarificationHttp>;
}): Promise<{ postId: string; sourcePostId: string; message: string }[]> {
  const channel = await input.store.directChannelForAuthor(input.lease, input.authorId, input.principalId);
  if (!channel) return [];
  const reader = await input.open(channel);
  try {
    const posts = await readDevMmDirectBotPosts({ ...channel, fetchPage: async (page, perPage) => {
      await input.store.renew(input.lease);
      return await reader.page(page, perPage);
    } });
    const replies: { postId: string; sourcePostId: string; message: string }[] = [];
    for (const post of posts) {
      const origin = await input.store.resolveDirectOrigin(input.lease, channel, post.postId);
      if (origin?.sourceKind === "PUBLIC" && input.sourcePostIds.includes(origin.sourcePostId) &&
        !(await input.store.isDirectClarificationPrompt(input.lease, channel, post.postId)))
        replies.push({ ...post, sourcePostId: origin.sourcePostId });
    }
    return replies;
  } finally {
    reader.close();
  }
}
