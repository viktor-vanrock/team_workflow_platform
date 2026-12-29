import type { EntityManager } from "typeorm";

import type { DevMmAssignSnapshot } from "./dev-mm-assign-draft-store.ts";
import {
  findDevMmCreateThreadPreview,
  verifyDevMmCreateThreadConfirmation,
  verifyDevMmCreateThreadPreview,
} from "./dev-mm-create-thread-confirmation.ts";

export function interpretDevMmAssignConfirmation(reply: string): "CONFIRM" | "OTHER" {
  if (typeof reply !== "string" || reply.length > 2000) return "OTHER";
  const normalized = reply
    .trim()
    .replace(/^@awp-bot\s+/iu, "")
    .replace(/[.!]+$/u, "")
    .trim();
  return /^подтверждаю\s+изменение\s+исполнителя\s+задачи$/iu.test(normalized)
    ? "CONFIRM"
    : "OTHER";
}

export function createDevMmAssignConfirmationVerifier(input: {
  channelId: string;
  rootId: string;
  authorId: string;
  fetchPage: (page: number, perPage: number) => Promise<unknown>;
}) {
  return {
    preview: async (
      scope: { channelId: string; rootId: string; authorId: string },
      proof: {
        previewPostId: string;
        previewDigest: string;
      },
    ) =>
      scope.channelId === input.channelId &&
      scope.rootId === input.rootId &&
      scope.authorId === input.authorId &&
      (await verifyDevMmCreateThreadPreview({ ...input, ...proof })),
    confirmation: async (
      scope: { channelId: string; rootId: string; authorId: string },
      proof: {
        previewPostId: string;
        previewDigest: string;
        confirmationPostId: string;
      },
    ) =>
      scope.channelId === input.channelId &&
      scope.rootId === input.rootId &&
      scope.authorId === input.authorId &&
      (await verifyDevMmCreateThreadConfirmation({
        ...input,
        ...proof,
        interpret: async ({ reply }) => interpretDevMmAssignConfirmation(reply),
      })),
  };
}

export async function processDevMmAssignConfirmation(input: {
  channelId: string;
  rootId: string;
  authorId: string;
  postId: string;
  fetchPage: (page: number, perPage: number) => Promise<unknown>;
  enqueue: (
    manager: EntityManager,
    snapshot: DevMmAssignSnapshot,
    draftId: string,
  ) => Promise<void>;
  store: {
    findPresented: (
      channelId: string,
      postId: string,
    ) => Promise<{ id: string; preview: string } | null>;
    confirm: (input: {
      id: string;
      previewPostId: string;
      preview: string;
      confirmationPostId: string;
      enqueue: (manager: EntityManager, snapshot: DevMmAssignSnapshot) => Promise<void>;
    }) => Promise<boolean>;
  };
}) {
  const draft = await findDevMmCreateThreadPreview({
    ...input,
    findPresented: async (channelId, postId) => await input.store.findPresented(channelId, postId),
  });
  if (!draft) return { state: "NO_PREVIEW" as const };
  try {
    const confirmed = await input.store.confirm({
      id: draft.id,
      previewPostId: draft.postId,
      preview: draft.preview,
      confirmationPostId: input.postId,
      enqueue: async (manager, snapshot) => await input.enqueue(manager, snapshot, draft.id),
    });
    return confirmed
      ? { state: "CONFIRMED" as const, id: draft.id }
      : { state: "NOT_CONFIRMED" as const };
  } catch (error) {
    if (error instanceof Error && error.message === "DEV_MM_ASSIGN_CONFIRMATION_UNVERIFIED")
      return { state: "NOT_CONFIRMED" as const };
    throw error;
  }
}
