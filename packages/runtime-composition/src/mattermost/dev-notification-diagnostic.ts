import { AsyncLocalStorage } from "node:async_hooks";

import type { DataSource } from "typeorm";

import { sha256 } from "@awp/platform-contracts";
import type { ConnectorCommand } from "@awp/platform-core";

const sendObservation = new AsyncLocalStorage<{ sent: boolean }>();

export function observeDevMattermostSend<T>(
  observation: { sent: boolean },
  work: () => Promise<T>,
): Promise<T> {
  return sendObservation.run(observation, work);
}

export function recordDevMattermostSend(method: string, path: string): void {
  if (method === "POST" && path === "/api/v4/posts") {
    const observation = sendObservation.getStore();
    if (observation) observation.sent = true;
  }
}

export async function logDevMattermostNotification(
  source: DataSource,
  command: ConnectorCommand,
  stage: "PICKED" | "POST_SENT" | "POST_FAILED" | "DELIVERED",
  code:
    | "OK"
    | "STARTED"
    | "HTTP_401"
    | "HTTP_403"
    | "HTTP_429"
    | "HTTP_OTHER"
    | "TIMEOUT"
    | "NETWORK_ERROR"
    | "EXPIRED"
    | "RATE_LIMITED"
    | "GUARD_DENIED"
    | "AUTH_DENIED"
    | "RESPONSE_INVALID"
    | "OTHER",
  httpStatus = 0,
): Promise<void> {
  try {
    const rows = (await source.query(
      "INSERT INTO consumer_inbox(consumer_key,message_id,message_hash,processed_at) VALUES($1,$2,$3,clock_timestamp()) ON CONFLICT DO NOTHING RETURNING message_id",
      [`dev-mattermost-diagnostic:${stage}`, command.id, sha256(`${stage}:${command.id}`)],
    )) as readonly unknown[];
    if (rows.length !== 1) return;
    let suffix = "--------";
    const intentId = command.source.notificationIntentId;
    if (typeof intentId === "string") {
      const intents = (await source
        .query(
          "SELECT source_event_ref FROM notification_intents WHERE workspace_id=$1 AND project_id=$2 AND id=$3",
          [command.workspaceId, command.projectId, intentId],
        )
        .catch(() => [])) as readonly { source_event_ref?: unknown }[];
      const reference = intents[0]?.source_event_ref;
      if (typeof reference === "string") {
        const match =
          /^draft:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}([0-9a-f]{8}):confirmed:[1-9][0-9]*$/iu.exec(
            reference,
          );
        if (match) suffix = match[1]!.toLowerCase();
      }
    }
    console.log(
      `DEV_MM_NOTIFY stage=${stage} code=${code} httpStatus=${httpStatus} draftSuffix=${suffix}`,
    );
  } catch {
    return;
  }
}
