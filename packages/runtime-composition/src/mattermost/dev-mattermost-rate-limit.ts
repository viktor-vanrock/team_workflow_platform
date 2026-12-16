import type { EntityManager } from "typeorm";

import { devMattermostEnabled, devMattermostNotificationLimits } from "./dev-mattermost-policy.ts";

export async function reserveDevMattermostRateSlot(
  manager: EntityManager,
  scope: Readonly<{ workspaceId: string; projectId: string }>,
  env: Readonly<Record<string, string | undefined>>,
): Promise<Date> {
  if (!devMattermostEnabled(env, scope) || !manager.queryRunner?.isTransactionActive)
    throw new Error("DEV_MATTERMOST_RATE_SCOPE_DENIED");
  await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
    `dev-mattermost-rate:${scope.workspaceId}:${scope.projectId}`,
  ]);
  const rows = (await manager.query(
    `SELECT clock_timestamp() AS observed_at,count(a.notification_intent_id)::integer AS attempts
       FROM notification_intents n JOIN notification_delivery_attempts a ON a.notification_intent_id=n.id
       WHERE n.workspace_id=$1 AND n.project_id=$2
         AND a.effect_invocation_started_at > clock_timestamp() - interval '60 seconds'`,
    [scope.workspaceId, scope.projectId],
  )) as { observed_at: Date; attempts: number }[];
  const row = rows[0];
  if (
    rows.length !== 1 ||
    !row ||
    !(row.observed_at instanceof Date) ||
    !Number.isFinite(row.observed_at.getTime()) ||
    !Number.isSafeInteger(row.attempts) ||
    row.attempts < 0
  )
    throw new Error("DEV_MATTERMOST_RATE_STATE_INVALID");
  if (row.attempts >= devMattermostNotificationLimits.maxRequestsPerMinute)
    throw new Error("DEV_MATTERMOST_RATE_LIMITED");
  return row.observed_at;
}
