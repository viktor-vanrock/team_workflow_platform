export async function prepareDevMmCreatePresentation(input: {
  draft: Record<string, unknown>;
  channelId: string;
  sourcePostId: string;
  expiresAt: Date;
  revalidate: (draft: Record<string, unknown>) => Promise<boolean>;
  store: {
    prepare: (input: { channelId: string; sourcePostId: string; draft: Record<string, unknown>; expiresAt: Date }) =>
      Promise<{ id: string }>;
    preview: (draftId: string) => Promise<string | null>;
    presented: (input: { draftId: string; channelId: string; postId: string; preview: string }) => Promise<boolean>;
  };
}) {
  const draft = structuredClone(input.draft);
  if (!(await input.revalidate(draft))) throw new Error("DEV_MM_CREATE_DRAFT_STALE");
  const saved = await input.store.prepare({ channelId: input.channelId, sourcePostId: input.sourcePostId,
    draft, expiresAt: input.expiresAt });
  const text = await input.store.preview(saved.id);
  if (!text) throw new Error("DEV_MM_CREATE_PREVIEW_UNAVAILABLE");
  if (!(await input.revalidate(draft))) throw new Error("DEV_MM_CREATE_DRAFT_STALE");
  return {
    draftId: saved.id,
    text,
    beforeSend: async () => await input.revalidate(draft),
    onDeliveredPost: async (post: { channelId: string; postId: string; text: string }) => {
      if (post.channelId !== input.channelId || post.text !== text || !(await input.store.presented({ draftId: saved.id, channelId: post.channelId,
        postId: post.postId, preview: text }))) throw new Error("DEV_MM_CREATE_PREVIEW_NOT_RECORDED");
    },
  };
}
