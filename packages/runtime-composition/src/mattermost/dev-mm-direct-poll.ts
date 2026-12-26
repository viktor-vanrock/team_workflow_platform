import { readDevMmDirectPage } from "./dev-mm-direct-page.ts";
import type { DevMmDirectChannel, DevMmPollLease, DevMmPollStore } from "./dev-mm-poll-store.ts";

export async function pollDevMmDirectChannel(input: {
  store: Pick<DevMmPollStore, "renew" | "nextDirectChannel" | "acceptDirectPage" | "stopDirectChannel">;
  lease: DevMmPollLease;
  open: (target: DevMmDirectChannel) => Promise<{
    page: (page: number, perPage: number) => Promise<unknown>;
    close: () => void;
  }>;
}): Promise<"EMPTY" | "ACCEPTED" | "DENIED" | "ANCHOR_MISSING"> {
  const channel = await input.store.nextDirectChannel(input.lease);
  if (!channel) return "EMPTY";
  const reader = await input.open(channel);
  try {
    const page = await readDevMmDirectPage({
      channelId: channel.channelId,
      authorId: channel.authorId,
      anchorPostId: channel.anchorPostId,
      initialized: true,
      fetchPage: async (number, perPage) => {
        await input.store.renew(input.lease);
        return await reader.page(number, perPage);
      },
    });
    if (page.state === "ANCHOR_MISSING") {
      await input.store.stopDirectChannel(input.lease, channel);
      return "ANCHOR_MISSING";
    }
    if (page.state !== "ACCEPTED" || page.anchorPostId === null)
      throw new Error("DEV_MM_DIRECT_CURSOR_CONFLICT");
    return await input.store.acceptDirectPage(input.lease, channel, page.anchorPostId, page.postIds)
      ? "ACCEPTED" : "DENIED";
  } finally {
    reader.close();
  }
}
