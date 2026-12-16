import { createHash } from "node:crypto";

import { devMattermostProfileIdentity } from "@awp/connector-mattermost";

import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";

export const devMattermostChannelId = devMattermostProfileIdentity.channelId;
export const devMattermostTeamId = devMattermostProfileIdentity.teamId;
export const devMattermostBotUserId = devMattermostProfileIdentity.botUserId;
export const devMattermostBotUsername = "awp-bot";
export const devMattermostCredentialField = "MATTERMOST_BOT_TOKEN";
export const devMattermostServerVersionRange = ">=10.3.5 <11.0.0";
export const devMattermostMembershipVerifiedDate = "2026-12-16";
export const devMattermostNotificationLimits = Object.freeze({
  channelKind: "PRIVATE" as const,
  classificationCeiling: "INTERNAL" as const,
  audience: "QA_PROJECT_MEMBERS" as const,
  requestTimeoutMs: 10_000,
  maxAttempts: 1,
  baseBackoffMs: 1,
  maxBackoffMs: 1,
  honorRetryAfter: true,
  maxRequestsPerMinute: 10,
  maxMessageCharacters: 512,
  mentionMode: "NONE" as const,
  messageExpirySeconds: 900,
});

export function devMattermostCredentialIdentityFingerprint(): string {
  const identity = ["mm.sberdevices.ru", devMattermostBotUserId, devMattermostTeamId].join("\n");
  return `sha256:${createHash("sha256").update(identity, "utf8").digest("hex")}`;
}

export function devMattermostEnabled(
  env: Readonly<Record<string, string | undefined>>,
  scope: Readonly<{ workspaceId: string; projectId: string }>,
): boolean {
  return (
    env.AWP_ENVIRONMENT === "NON_PROD" &&
    env.AWP_SUPERADMIN_ENVIRONMENT === "dev" &&
    env.AWP_DEV_MATTERMOST_ENABLED === "true" &&
    scope.workspaceId === devQaWorkspaceId &&
    scope.projectId === devQaProjectId
  );
}

export function devMattermostEndpoint() {
  return {
    origin: "https://mm.sberdevices.ru",
    addressRanges: ["172.20.10.109/32"],
    routes: [{ path: "/api/v4/posts", match: "EXACT" as const, methods: ["POST"], queryKeys: [] }],
  };
}
