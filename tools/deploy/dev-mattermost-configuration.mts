import { mattermostConnectorManifest } from "../../packages/connector-mattermost/src/manifest.ts";
import {
  designContractRegistry,
  OfflineSchemaRegistry,
  sha256,
} from "../../packages/platform-contracts/src/index.ts";
import type { ConnectionContent, ProfileContent } from "../../packages/platform-core/src/index.ts";
import {
  devMattermostChannelId,
  devMattermostEnabled,
  devMattermostTeamId,
} from "../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { integrationConfigurationHash } from "../../packages/runtime-composition/src/onboarding/configuration-hash.ts";
import { generateDevMattermostMembershipEvidence } from "./dev-mattermost-membership-evidence.mts";
import { devMattermostProfileId, generateDevMattermostProfile } from "./dev-mattermost-profile.mts";

export const devMattermostConnectionId = "0f8d6676-95bd-4fc2-bda8-bf6d9f149201";
const scopeSchemaId = "urn:awp:schemas:004:dev-mattermost-channel-scope:v1";
const scopeSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: scopeSchemaId,
  type: "object",
  additionalProperties: false,
  required: ["teamId", "channelId"],
  properties: {
    teamId: { const: devMattermostTeamId },
    channelId: { const: devMattermostChannelId },
  },
};
const scopeDigest = sha256(scopeSchema);
const scopeRegistry = new OfflineSchemaRegistry([
  {
    contributionKey: "dev-mattermost-channel-scope",
    contributionOrder: 0,
    sourcePath: "tools/deploy/dev-mattermost-configuration.mts",
    id: scopeSchemaId,
    digest: scopeDigest,
    schema: scopeSchema,
  },
]);

export function generateDevMattermostConfiguration(
  input: Readonly<{
    env: NodeJS.ProcessEnv;
    workspaceId: string;
    projectId: string;
    channelId: string;
    evidence: ReturnType<typeof generateDevMattermostMembershipEvidence>;
    activeAliases: Parameters<typeof generateDevMattermostProfile>[0]["activeAliases"];
  }>,
) {
  if (!devMattermostEnabled(input.env, input) || input.channelId !== devMattermostChannelId)
    throw new Error("DEV_MATTERMOST_CONFIGURATION_SCOPE_DENIED");
  const connectorRef = {
    key: mattermostConnectorManifest.metadata.key,
    version: mattermostConnectorManifest.metadata.version,
  };
  const connection: ConnectionContent = {
    key: "dev-mattermost-connection",
    connectorRef,
    environmentClass: "NON_PROD",
    endpoint: "https://mm.sberdevices.ru",
    serviceIdentitySecretRef: "secretref://dev/mattermost-write",
    quarantineClassificationKey: "RESTRICTED",
    dataClassificationKey: "INTERNAL",
  };
  const connectionHash = integrationConfigurationHash("connection", {
    ...connection,
    revisionId: "deterministic",
  }) as `sha256:${string}`;
  const externalScope = {
    schemaRef: { id: scopeSchemaId, version: 1, digest: scopeDigest },
    value: { teamId: devMattermostTeamId, channelId: devMattermostChannelId },
  };
  scopeRegistry.validate(externalScope);
  const mattermostProfile = generateDevMattermostProfile({
    ...input,
    connectionRef: { id: devMattermostConnectionId, version: 1, digest: connectionHash },
  });
  const profileSchemaId = "urn:awp:schemas:004:mattermost-profile:v1";
  const profile: ProfileContent = {
    key: "dev-mattermost-profile",
    connectorRef,
    connectionRef: { id: devMattermostConnectionId, version: 1 },
    dataClassificationKey: "INTERNAL",
    capabilityConfigurations: [
      {
        capabilityKey: "messaging.notify",
        exactContractVersion: "1.0.0",
        operations: [
          {
            operation: "notification.send",
            effect: "WRITE",
            idempotencyStrategy: "RECONCILIATION",
            confirmationMode: "READ_BACK",
          },
        ],
        environmentScopes: ["NON_PROD"],
        allowedDataClassifications: ["INTERNAL"],
        externalScope,
      },
    ],
    profileConfiguration: {
      schemaRef: {
        id: profileSchemaId,
        version: 1,
        digest: designContractRegistry.digest(profileSchemaId),
      },
      value: mattermostProfile,
    },
  };
  designContractRegistry.validate(profile.profileConfiguration!);
  const profileHash = integrationConfigurationHash("connector_profile", {
    ...profile,
    revisionId: "deterministic",
  }) as `sha256:${string}`;
  return {
    connection,
    connectionRef: { id: devMattermostConnectionId, version: 1, contentHash: connectionHash },
    profile,
    profileRef: { id: devMattermostProfileId, version: 1, contentHash: profileHash },
  };
}
