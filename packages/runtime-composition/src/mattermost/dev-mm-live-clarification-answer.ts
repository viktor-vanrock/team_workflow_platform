import type { DataSource } from "typeorm";

import { formatDevMmSelectedAssignee } from "./dev-mm-live-assignee-answer.ts";
import { readDevMmLiveAssignees } from "./dev-mm-live-assignees.ts";
import { resolveDevMmLiveClarificationChoice } from "./dev-mm-live-clarifications.ts";

export async function answerDevMmLiveClarification(input: {
  source: DataSource;
  env: Readonly<Record<string, string | undefined>>;
  clarificationId: string;
  principalId: string;
  authorId: string;
  channelId: string;
  promptPostId: string;
  bindingId: string;
  replyPostId: string;
  kind: "ASSIGNED_LIST" | "ASSIGNED_COUNT";
  responseState: "NOT_STARTED" | "IN_FLIGHT";
  readIdentity: (target: { connectionId: string; externalEntityId: string }) => Promise<{ login: string; displayName: string | null } | null>;
  renew?: () => Promise<void>;
}): Promise<string | null> {
  const resolve = async () => await input.source.transaction((manager) =>
    resolveDevMmLiveClarificationChoice(manager, input.env, { ...input, state: "PROCESSING" }),
  );
  const initial = await resolve();
  if (!initial) return null;
  await input.renew?.();
  let identity: Awaited<ReturnType<typeof input.readIdentity>>;
  try {
    identity = await input.readIdentity({ connectionId: initial.connectionId, externalEntityId: initial.externalEntityId });
  } catch {
    return null;
  }
  if (!identity || identity.login !== initial.login || identity.displayName !== initial.displayName) return null;
  const result = await readDevMmLiveAssignees(input);
  if (result.state !== "OK") return null;
  const matches = result.assignees.filter((assignee) =>
    assignee.connectionId === initial.connectionId && assignee.login === initial.login && assignee.displayName === initial.displayName,
  );
  if (matches.length !== 1 || !matches[0]!.tasks.some((task) => task.binding_id === initial.bindingId)) return null;
  const current = await resolve();
  if (!current || JSON.stringify(initial) !== JSON.stringify(current)) return null;
  return formatDevMmSelectedAssignee(matches[0]!, input.kind === "ASSIGNED_COUNT" ? "COUNT" : "LIST");
}
