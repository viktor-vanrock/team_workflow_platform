import type { EntityManager } from "typeorm";

import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import { devMattermostBotUserId } from "./dev-mattermost-policy.ts";
import { currentDevMmPollReadAuthority } from "./dev-mm-poll-read-authority.ts";

const identifier = /^[a-z0-9]{26}$/u;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;

export async function isDevMmDirectChannelActive(
  manager: EntityManager,
  env: Readonly<Record<string, string | undefined>>,
  input: { authorId: string; principalId: string; channelId: string },
): Promise<boolean> {
  if (!manager.queryRunner?.isTransactionActive) throw new Error("DEV_MM_DIRECT_TRANSACTION_REQUIRED");
  if (!identifier.test(input.authorId) || input.authorId === devMattermostBotUserId ||
    !identifier.test(input.channelId) || !uuid.test(input.principalId))
    throw new Error("DEV_MM_DIRECT_INPUT_INVALID");
  const authority = await currentDevMmPollReadAuthority(manager, env, input.authorId);
  if (authority.state !== "ALLOWED" || authority.principalId !== input.principalId) return false;
  const rows = await manager.query(
    `SELECT 1 FROM dev_mm_direct_channels WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3
       AND author_mm_user_id=$4 AND principal_id=$5 AND polling_state='ACTIVE' FOR SHARE`,
    [devQaWorkspaceId, devQaProjectId, input.channelId, input.authorId, input.principalId],
  ) as unknown[];
  return rows.length === 1;
}

export async function isDevMmDirectDeliveryActive(
  manager: EntityManager,
  env: Readonly<Record<string, string | undefined>>,
  input: { authorId: string; principalId: string; channelId: string; postId: string; fence: string },
): Promise<boolean> {
  if (!identifier.test(input.postId) || !/^[1-9][0-9]*$/u.test(input.fence))
    throw new Error("DEV_MM_DIRECT_INPUT_INVALID");
  if (!(await isDevMmDirectChannelActive(manager, env, input))) return false;
  const rows = await manager.query(
    `SELECT 1 FROM dev_mm_direct_inbox WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3
       AND author_mm_user_id=$4 AND principal_id=$5 AND post_id=$6 AND processing_state='PROCESSING'
       AND processing_fence=$7 AND delivery_state='IN_FLIGHT' FOR SHARE`,
    [devQaWorkspaceId, devQaProjectId, input.channelId, input.authorId, input.principalId, input.postId, input.fence],
  ) as unknown[];
  return rows.length === 1;
}
