import { pilotContentHash } from "../../packages/platform-core/src/index.ts";
import {
  devMattermostBotUserId,
  devMattermostChannelId,
  devMattermostEnabled,
  devMattermostTeamId,
} from "../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import {
  devQaProjectId,
  devQaWorkspaceId,
} from "../../packages/runtime-composition/src/pilot/dev-qa-config.ts";

export function generateDevMattermostMembershipEvidence(
  input: Readonly<{
    env: Readonly<Record<string, string | undefined>>;
    workspaceId: string;
    projectId: string;
    channelId: string;
    recordedAt: string;
  }>,
) {
  if (
    !devMattermostEnabled(input.env, input) ||
    input.workspaceId !== devQaWorkspaceId ||
    input.projectId !== devQaProjectId ||
    input.channelId !== devMattermostChannelId
  )
    throw new Error("DEV_MATTERMOST_MEMBERSHIP_SCOPE_DENIED");
  const date = new Date(input.recordedAt);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== input.recordedAt)
    throw new Error("DEV_MATTERMOST_MEMBERSHIP_DATE_INVALID");
  const document = Object.freeze({
    schemaVersion: 1,
    kind: "DEV_MANUAL_MEMBERSHIP_ATTESTATION",
    attestedBy: "SERVICE",
    verificationMethod: "OPERATOR_MANUAL",
    apiVerified: false,
    humanAcceptance: false,
    assertion:
      "членство бота в канале проверено оператором вручную в день записи, worker это не проверяет",
    recordedAt: input.recordedAt,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    teamId: devMattermostTeamId,
    botUserId: devMattermostBotUserId,
    channelId: input.channelId,
  });
  return Object.freeze({ document, hash: pilotContentHash(document) });
}
