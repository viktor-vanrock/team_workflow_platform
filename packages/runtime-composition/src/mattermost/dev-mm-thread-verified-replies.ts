import type { DataSource } from "typeorm";

import { formatDevMmSelectedAssignee, formatDevMmSelectedKeys } from "./dev-mm-live-assignee-answer.ts";
import { readDevMmLiveAssignees } from "./dev-mm-live-assignees.ts";

export async function verifyDevMmThreadReplies(input: {
  source: DataSource;
  env: Readonly<Record<string, string | undefined>>;
  authorId: string;
  principalId: string;
  replies: { postId: string; sourcePostId: string; message: string }[];
  readIdentity: (target: { connectionId: string; externalEntityId: string }) => Promise<{ login: string; displayName: string | null } | null>;
  renew?: () => Promise<void>;
}): Promise<typeof input.replies> {
  if (!input.replies.length) return [];
  const snapshot = await readDevMmLiveAssignees(input);
  if (snapshot.state === "DENIED") throw new Error("DEV_MM_POLL_AUTH_DENIED");
  if (snapshot.state !== "OK") throw new Error("DEV_MM_THREAD_CONTEXT_UNAVAILABLE");
  const allowed = new Set(snapshot.assignees.flatMap((assignee) => [
    formatDevMmSelectedAssignee(assignee, "LIST"),
    formatDevMmSelectedAssignee(assignee, "COUNT"),
    formatDevMmSelectedKeys(assignee),
  ]).filter((text): text is string => text !== undefined));
  return input.replies.filter((reply) => allowed.has(reply.message));
}
