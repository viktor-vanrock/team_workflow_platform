import type { DataSource } from "typeorm";

import { parseDevMmDirectMessages } from "../hermes/dev-mm-tool-plan.ts";
import { isDevMmDirectChannelActive } from "./dev-mm-direct-authority.ts";
import { readDevMmDirectHistory } from "./dev-mm-direct-page.ts";
import type { DevMmDirectChannel, DevMmDirectOrigin, DevMmPollLease, DevMmPollStore } from "./dev-mm-poll-store.ts";

export type DevMmDirectContextEntry = {
  postId: string;
  role: "USER" | "BOT";
  message: string;
  rootId: string;
  origin?: DevMmDirectOrigin;
};

export async function readDevMmDirectContext(input: {
  source: DataSource;
  env: Readonly<Record<string, string | undefined>>;
  store: Pick<DevMmPollStore, "renew" | "resolveDirectOrigin" | "directClarificationState" | "isDirectClarificationPrompt">;
  lease: DevMmPollLease;
  item: DevMmDirectChannel & { postId: string };
  fetchPage: (page: number, perPage: number) => Promise<unknown>;
}): Promise<DevMmDirectContextEntry[] | null> {
  await input.store.renew(input.lease);
  const allowed = await input.source.transaction((manager) => isDevMmDirectChannelActive(manager, input.env, input.item));
  if (!allowed) return null;
  const posts = await readDevMmDirectHistory({ ...input.item, fetchPage: async (page, perPage) => {
    await input.store.renew(input.lease);
    return await input.fetchPage(page, perPage);
  } });
  if (!posts) return null;
  const context: DevMmDirectContextEntry[] = [];
  for (const post of posts) {
    if (post.role === "USER") {
      if (post.postId === input.item.postId ||
        await input.store.directClarificationState(input.lease, { ...input.item, postId: post.postId }, post.rootId) === "NONE")
        context.push(post);
    }
    else {
      const origin = await input.store.resolveDirectOrigin(input.lease, input.item, post.postId);
      if (origin && !(await input.store.isDirectClarificationPrompt(input.lease, input.item, post.postId)))
        context.push({ ...post, origin });
    }
  }
  while (context.length > 1) {
    try {
      parseDevMmDirectMessages(context.map(({ role, message }) => ({ role, message })));
      break;
    } catch {
      context.shift();
    }
  }
  try {
    parseDevMmDirectMessages(context.map(({ role, message }) => ({ role, message })));
  } catch {
    return null;
  }
  const currentAuthority = await input.source.transaction((manager) => isDevMmDirectChannelActive(manager, input.env, input.item));
  return currentAuthority ? context : null;
}
