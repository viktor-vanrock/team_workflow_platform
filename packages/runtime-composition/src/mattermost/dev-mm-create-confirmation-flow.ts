import type { EntityManager } from "typeorm";

import { readDevMmDirectPreviousBotPost } from "./dev-mm-direct-page.ts";

export async function processDevMmCreateConfirmation(input: {
  channelId: string;
  authorId: string;
  postId: string;
  fetchPage: (page: number, perPage: number) => Promise<unknown>;
  store: {
    findPresented: (channelId: string, previewPostId: string) => Promise<{ id: string; preview: string } | null>;
    confirmAndEnqueue: (input: { draftId: string; channelId: string; previewPostId: string; preview: string;
      confirmationPostId: string; enqueue: (manager: EntityManager, draft: Record<string, unknown>) => Promise<void> }) => Promise<boolean>;
  };
  enqueue: (manager: EntityManager, draft: Record<string, unknown>, draftId: string) => Promise<void>;
}) {
  const previewPostId = await readDevMmDirectPreviousBotPost(input);
  if (!previewPostId) return { state: "NO_PREVIEW" as const };
  const draft = await input.store.findPresented(input.channelId, previewPostId);
  if (!draft) return { state: "NO_PREVIEW" as const };
  let confirmed: boolean;
  try {
    confirmed = await input.store.confirmAndEnqueue({ draftId: draft.id, channelId: input.channelId,
      previewPostId, preview: draft.preview, confirmationPostId: input.postId,
      enqueue: async (manager, snapshot) => await input.enqueue(manager, snapshot, draft.id) });
  } catch (error) {
    if (error instanceof Error && error.message === "DEV_MM_CREATE_CONFIRMATION_UNVERIFIED")
      return { state: "NOT_CONFIRMED" as const };
    throw error;
  }
  if (!confirmed) return { state: "NOT_CONFIRMED" as const };
  return { state: "QUEUED" as const };
}
