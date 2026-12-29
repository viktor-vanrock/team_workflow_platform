import type { DevMmAssignSnapshot } from "./dev-mm-assign-draft-store.ts";

export async function prepareDevMmAssignPresentation(input: {
  snapshot: DevMmAssignSnapshot;
  channelId: string;
  sourcePostId: string;
  expiresAt: Date;
  revalidate: (snapshot: DevMmAssignSnapshot) => Promise<boolean>;
  store: {
    prepare: (input: {
      sourcePostId: string;
      snapshot: DevMmAssignSnapshot;
      expiresAt: Date;
    }) => Promise<{ id: string }>;
    preview: (id: string) => Promise<string | null>;
    presented: (input: { id: string; postId: string; preview: string }) => Promise<boolean>;
  };
}) {
  const snapshot = structuredClone(input.snapshot);
  if (!(await input.revalidate(snapshot))) throw new Error("DEV_MM_ASSIGN_DRAFT_STALE");
  const saved = await input.store.prepare({
    sourcePostId: input.sourcePostId,
    snapshot,
    expiresAt: input.expiresAt,
  });
  const text = await input.store.preview(saved.id);
  if (!text) throw new Error("DEV_MM_ASSIGN_PREVIEW_UNAVAILABLE");
  if (!(await input.revalidate(snapshot))) throw new Error("DEV_MM_ASSIGN_DRAFT_STALE");
  return {
    draftId: saved.id,
    text,
    beforeSend: async () => await input.revalidate(snapshot),
    onDeliveredPost: async (post: { channelId: string; postId: string; text: string }) => {
      if (
        post.channelId !== input.channelId ||
        post.text !== text ||
        !(await input.store.presented({ id: saved.id, postId: post.postId, preview: text }))
      )
        throw new Error("DEV_MM_ASSIGN_PREVIEW_NOT_RECORDED");
    },
  };
}
