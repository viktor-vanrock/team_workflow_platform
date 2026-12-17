import { gitLabConnectorManifest } from "../../packages/connector-gitlab/src/manifest.ts";
import { OfflineSchemaRegistry, sha256 } from "../../packages/platform-contracts/src/index.ts";
import type { ConnectionContent, ProfileContent } from "../../packages/platform-core/src/index.ts";
import { integrationConfigurationHash } from "../../packages/runtime-composition/src/onboarding/configuration-hash.ts";
import { devGitLabEnabled, devGitLabEndpoint } from "../../packages/runtime-composition/src/pilot/dev-gitlab-network.ts";
import { mapDevGitLabReadOperations } from "../../packages/runtime-composition/src/pilot/dev-gitlab-read-profile.ts";

export const devGitLabConnectionId = "0f8d6676-95bd-4fc2-bda8-bf6d9f149301";
export const devGitLabProfileId = "0f8d6676-95bd-4fc2-bda8-bf6d9f149303";
export const devGitLabBindingId = "0f8d6676-95bd-4fc2-bda8-bf6d9f149304";

const schemaId = "urn:awp:schemas:005:dev-gitlab-project-scope:v1";
const schema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: schemaId,
  type: "object",
  additionalProperties: false,
  required: ["projectId"],
  properties: { projectId: { const: 141564 } },
};
const schemaDigest = sha256(schema);
const registry = new OfflineSchemaRegistry([{
  contributionKey: "dev-gitlab-project-scope",
  contributionOrder: 0,
  sourcePath: "tools/deploy/dev-gitlab-configuration.mts",
  id: schemaId,
  digest: schemaDigest,
  schema,
}]);

export function generateDevGitLabConfiguration(input: Readonly<{
  env: NodeJS.ProcessEnv;
  workspaceId: string;
  projectId: string;
}>) {
  if (!devGitLabEnabled(input.env, input)) throw new Error("DEV_GITLAB_CONFIGURATION_SCOPE_DENIED");
  const connectorRef = {
    key: gitLabConnectorManifest.metadata.key,
    version: gitLabConnectorManifest.metadata.version,
  };
  const connection: ConnectionContent = {
    key: "dev-gitlab-read-connection",
    connectorRef,
    environmentClass: "NON_PROD",
    endpoint: devGitLabEndpoint().origin,
    serviceIdentitySecretRef: "secretref://dev/gitlab-read",
    quarantineClassificationKey: "RESTRICTED",
    dataClassificationKey: "INTERNAL",
  };
  const connectionHash = integrationConfigurationHash("connection", {
    ...connection, revisionId: "deterministic",
  }) as `sha256:${string}`;
  const connectionRef = { id: devGitLabConnectionId, version: 1, contentHash: connectionHash };
  const externalScope = {
    schemaRef: { id: schemaId, version: 1, digest: schemaDigest },
    value: { projectId: 141564 },
  };
  registry.validate(externalScope);
  const readOperations = mapDevGitLabReadOperations({
    ...input,
    capabilityKey: "source-context.read",
    contractVersion: "1.0.0",
    operations: ["merge-request.read", "commit.read", "build.read"],
    idempotencyStrategy: "NONE",
    confirmationMode: "AUTHORITATIVE_READ",
  });
  const profile: ProfileContent = {
    key: "dev-gitlab-read-profile",
    connectorRef,
    connectionRef,
    dataClassificationKey: "INTERNAL",
    capabilityConfigurations: [{
      capabilityKey: "source-context.read",
      exactContractVersion: "1.0.0",
      operations: readOperations,
      environmentScopes: ["NON_PROD"],
      allowedDataClassifications: ["INTERNAL"],
      externalScope,
    }],
  };
  const profileHash = integrationConfigurationHash("connector_profile", {
    ...profile, revisionId: "deterministic",
  }) as `sha256:${string}`;
  return {
    connection,
    connectionRef,
    profile,
    profileRef: { id: devGitLabProfileId, version: 1, contentHash: profileHash },
  };
}
