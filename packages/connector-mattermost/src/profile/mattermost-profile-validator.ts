import type { MattermostPilotMetadataPackage } from "@awp/platform-contracts";

export interface MattermostProfileCandidate {
  readonly workspaceId: string;
  readonly projectId: string;
  readonly teamId: string;
  readonly botUserId: string;
  readonly channelIds: readonly string[];
}

export interface MattermostProfileValidationInput {
  readonly metadata: MattermostPilotMetadataPackage;
  readonly profile: MattermostProfileCandidate;
  readonly activeAliases?: readonly MattermostProfileCandidate[];
}

export const devMattermostProfileIdentity = Object.freeze({
  workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c",
  projectId: "014a1180-bd9d-4904-9b77-91e917967aaa",
  teamId: "auo8bm3x37bytxx1e3temen9fe",
  botUserId: "19f3tquumty7f8k1tdo6wu845o",
  channelId: "knqa7tsun7fht8stxzh6zifa9o",
});

function assertNoActiveAliases(
  profile: MattermostProfileCandidate,
  aliases: readonly MattermostProfileCandidate[],
): void {
  for (const alias of aliases) {
    if (alias.workspaceId === profile.workspaceId && alias.projectId === profile.projectId)
      continue;
    if (
      alias.botUserId === profile.botUserId ||
      alias.channelIds.some((id) => profile.channelIds.includes(id))
    )
      throw new Error("MATTERMOST_PROFILE_ACTIVE_ALIAS_CONFLICT");
  }
}

export function validateDevMattermostProfile(
  input: Readonly<{
    env: Readonly<Record<string, string | undefined>>;
    profile: MattermostProfileCandidate;
    activeAliases?: readonly MattermostProfileCandidate[];
  }>,
): Readonly<{ status: "VALID"; projectId: string; reconciliation: "NONE_AMBIGUOUS" }> {
  const { env, profile } = input;
  if (
    env.AWP_ENVIRONMENT !== "NON_PROD" ||
    env.AWP_SUPERADMIN_ENVIRONMENT !== "dev" ||
    env.AWP_DEV_MATTERMOST_ENABLED !== "true" ||
    profile.workspaceId !== devMattermostProfileIdentity.workspaceId ||
    profile.projectId !== devMattermostProfileIdentity.projectId
  )
    throw new Error("MATTERMOST_DEV_PROFILE_SCOPE_DENIED");
  if (
    profile.teamId !== devMattermostProfileIdentity.teamId ||
    profile.botUserId !== devMattermostProfileIdentity.botUserId
  )
    throw new Error("MATTERMOST_PROFILE_IDENTITY_MISMATCH");
  if (
    profile.channelIds.length !== 1 ||
    profile.channelIds[0] !== devMattermostProfileIdentity.channelId
  )
    throw new Error("MATTERMOST_PROFILE_CHANNEL_INVALID");
  assertNoActiveAliases(profile, input.activeAliases ?? []);
  return Object.freeze({
    status: "VALID",
    projectId: profile.projectId,
    reconciliation: "NONE_AMBIGUOUS",
  });
}

export function validateMattermostProfile(input: MattermostProfileValidationInput): Readonly<{
  status: "VALID";
  projectId: string;
  reconciliation: "PENDING_POST_ID" | "EFFECT_MARKER";
}> {
  const { metadata, profile } = input;
  if (profile.workspaceId !== metadata.workspaceId || profile.projectId !== metadata.projectId)
    throw new Error("MATTERMOST_PROFILE_SCOPE_MISMATCH");
  if (profile.teamId !== metadata.teamId || profile.botUserId !== metadata.botUserId)
    throw new Error("MATTERMOST_PROFILE_IDENTITY_MISMATCH");
  if (
    profile.channelIds.length === 0 ||
    new Set(profile.channelIds).size !== profile.channelIds.length ||
    profile.channelIds.some((id) => !metadata.channelIds.includes(id))
  )
    throw new Error("MATTERMOST_PROFILE_CHANNEL_INVALID");
  assertNoActiveAliases(profile, input.activeAliases ?? []);
  const limits = metadata.validatedServerLimits as Readonly<Record<string, unknown>>;
  if (limits.pendingPostIdLookupSupported !== true && limits.effectMarkerLookupSupported !== true)
    throw new Error("MATTERMOST_PROFILE_RECONCILIATION_UNSUPPORTED");
  return Object.freeze({
    status: "VALID",
    projectId: profile.projectId,
    reconciliation:
      limits.pendingPostIdLookupSupported === true ? "PENDING_POST_ID" : "EFFECT_MARKER",
  });
}
