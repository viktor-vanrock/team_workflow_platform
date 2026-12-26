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
  if (!input.replies.length) {
    console.log("DEV_MM_THREAD_REPLIES stage=VERIFY state=EMPTY posts=0 accepted=0");
    return [];
  }
  const snapshot = await readDevMmLiveAssignees(input);
  if (snapshot.state === "DENIED") {
    console.log(`DEV_MM_THREAD_REPLIES stage=VERIFY state=DENIED posts=${Math.min(input.replies.length, 50)} accepted=0`);
    throw new Error("DEV_MM_POLL_AUTH_DENIED");
  }
  if (snapshot.state !== "OK") {
    console.log(`DEV_MM_THREAD_REPLIES stage=VERIFY state=UNAVAILABLE posts=${Math.min(input.replies.length, 50)} accepted=0`);
    throw new Error("DEV_MM_THREAD_CONTEXT_UNAVAILABLE");
  }
  const allowed = new Set(snapshot.assignees.flatMap((assignee) => [
    formatDevMmSelectedAssignee(assignee, "LIST"),
    formatDevMmSelectedAssignee(assignee, "COUNT"),
    formatDevMmSelectedAssignee(assignee, "STATUSES"),
    formatDevMmSelectedKeys(assignee),
  ]).filter((text): text is string => text !== undefined));
  const verified = input.replies.filter((reply) => allowed.has(reply.message));
  console.log(`DEV_MM_THREAD_REPLIES stage=VERIFY state=OK posts=${Math.min(input.replies.length, 50)} accepted=${Math.min(verified.length, 50)}`);
  return verified;
}
