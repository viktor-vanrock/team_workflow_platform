import {
  type MattermostProfileCandidate,
  validateDevMattermostProfile,
} from "../../packages/connector-mattermost/src/profile/mattermost-profile-validator.ts";
import { designContractRegistry } from "../../packages/platform-contracts/src/index.ts";
import { pilotContentHash } from "../../packages/platform-core/src/index.ts";
import {
  devJiraNotificationTemplateHash,
  devJiraNotificationTemplateRef,
  devJiraNotificationVariablesSchemaRef,
} from "../../packages/runtime-composition/src/mattermost/dev-jira-notification.ts";
import {
  devMattermostBotUserId,
  devMattermostChannelId,
  devMattermostCredentialIdentityFingerprint,
  devMattermostNotificationLimits,
  devMattermostServerVersionRange,
  devMattermostTeamId,
} from "../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { generateDevMattermostMembershipEvidence } from "./dev-mattermost-membership-evidence.mts";
import { resolveDevMattermostProfileAdapter } from "./dev-mattermost-profile-adapter.mts";

export const devMattermostProfileId = "0f8d6676-95bd-4fc2-bda8-bf6d9f149203";

export function generateDevMattermostProfile(
  input: Readonly<{
    env: NodeJS.ProcessEnv;
    workspaceId: string;
    projectId: string;
    channelId: string;
    connectionRef: Readonly<{ id: string; version: number; digest: `sha256:${string}` }>;
    evidence: ReturnType<typeof generateDevMattermostMembershipEvidence>;
    activeAliases: readonly MattermostProfileCandidate[];
  }>,
) {
  validateDevMattermostProfile({
    env: input.env,
    profile: {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      teamId: devMattermostTeamId,
      botUserId: devMattermostBotUserId,
      channelIds: [input.channelId],
    },
    activeAliases: input.activeAliases,
  });
  const expectedEvidence = generateDevMattermostMembershipEvidence({
    env: input.env,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    channelId: input.channelId,
    recordedAt: input.evidence.document.recordedAt,
  });
  if (
    input.evidence.hash !== expectedEvidence.hash ||
    pilotContentHash(input.evidence.document) !== expectedEvidence.hash
  )
    throw new Error("DEV_MATTERMOST_PROFILE_EVIDENCE_INVALID");
  const adapter = resolveDevMattermostProfileAdapter({
    ...input,
    manifestFamily: "mattermost-v4",
  });
  const { channelKind, classificationCeiling, audience, ...notificationPolicy } =
    devMattermostNotificationLimits;
  const semantic = {
    schemaVersion: "mattermost-profile@1.0.0",
    profileId: devMattermostProfileId,
    profileVersion: 1,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    environmentClass: "DEVELOPMENT",
    connectionRef: input.connectionRef,
    serverCompatibility: {
      ...adapter,
      serverVersionRange: devMattermostServerVersionRange,
      apiFamily: "v4",
    },
    teamId: devMattermostTeamId,
    bot: {
      userId: devMattermostBotUserId,
      credentialIdentityFingerprint: devMattermostCredentialIdentityFingerprint(),
      membershipEvidenceHash: input.evidence.hash,
    },
    channelBindings: [
      {
        channelId: devMattermostChannelId,
        channelKind,
        purpose: "REQUEST_STATUS",
        audience,
        classificationCeiling,
      },
    ],
    ingressContractRefs: [],
    interactionPolicy: {
      directMessageMode: "DISABLED",
      directMessageClassificationCeiling: "INTERNAL",
      projectChannelContentMode: "MINIMAL_SUMMARY_ONLY",
      webFallbackMode: "ENABLED",
      highRiskActionMode: "WEB_ONLY",
    },
    templates: [
      {
        templateRef: devJiraNotificationTemplateRef,
        templateHash: devJiraNotificationTemplateHash,
        variablesSchemaRef: devJiraNotificationVariablesSchemaRef(),
        classificationCeiling,
        audiences: [audience],
      },
    ],
    notificationPolicy,
    reconciliationMode: "NONE_AMBIGUOUS",
    productionDenied: true,
  };
  const profile = { ...semantic, profileDigest: pilotContentHash(semantic) };
  designContractRegistry.validateById("urn:awp:schemas:004:mattermost-profile:v1", profile);
  return profile;
}
