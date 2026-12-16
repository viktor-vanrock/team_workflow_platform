import { describe, expect, it } from "vitest";

import { mattermostConnectorManifest } from "../../../packages/connector-mattermost/src/manifest.ts";
import { integrationConfigurationHash } from "../../../packages/runtime-composition/src/onboarding/configuration-hash.ts";
import { generateDevMattermostConfiguration } from "../../../tools/deploy/dev-mattermost-configuration.mts";
import { generateDevMattermostMembershipEvidence } from "../../../tools/deploy/dev-mattermost-membership-evidence.mts";

const env = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_DEV_MATTERMOST_ENABLED: "true",
};
const scope = {
  workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c",
  projectId: "014a1180-bd9d-4904-9b77-91e917967aaa",
  channelId: "knqa7tsun7fht8stxzh6zifa9o",
};
const input = {
  env,
  ...scope,
  evidence: generateDevMattermostMembershipEvidence({
    ...scope,
    env,
    recordedAt: "2026-12-16T00:00:00.000Z",
  }),
  activeAliases: [],
};

describe("fixed demo Mattermost configuration", () => {
  it("pins a scoped profile to the content hash of the immutable connection", () => {
    const generated = generateDevMattermostConfiguration(input);
    expect(generateDevMattermostConfiguration(input)).toEqual(generated);
    expect(generated.connection.connectorRef).toEqual({
      key: mattermostConnectorManifest.metadata.key,
      version: mattermostConnectorManifest.metadata.version,
    });
    expect(generated.connectionRef.contentHash).toBe(
      integrationConfigurationHash("connection", {
        ...generated.connection,
        revisionId: "irrelevant",
      }),
    );
    expect(generated.profileRef.contentHash).toBe(
      integrationConfigurationHash("connector_profile", {
        ...generated.profile,
        revisionId: "irrelevant",
      }),
    );
    expect(generated.profile.profileConfiguration?.value).toMatchObject({
      connectionRef: {
        id: generated.connectionRef.id,
        version: 1,
        digest: generated.connectionRef.contentHash,
      },
      bot: { membershipEvidenceHash: input.evidence.hash },
    });
    expect(generated.profile.capabilityConfigurations).toMatchObject([
      {
        capabilityKey: "messaging.notify",
        operations: [{ operation: "notification.send" }],
        externalScope: { value: { channelId: scope.channelId } },
      },
    ]);
  });
  it("rejects missing flags, other scope, invalid evidence and conflicting aliases", () => {
    for (const flag of Object.keys(env))
      expect(() =>
        generateDevMattermostConfiguration({ ...input, env: { ...env, [flag]: undefined } }),
      ).toThrow();
    for (const change of [{ workspaceId: "other" }, { projectId: "other" }, { channelId: "other" }])
      expect(() => generateDevMattermostConfiguration({ ...input, ...change })).toThrow();
    expect(() =>
      generateDevMattermostConfiguration({
        ...input,
        evidence: { ...input.evidence, hash: `sha256:${"b".repeat(64)}` },
      }),
    ).toThrow();
    expect(() =>
      generateDevMattermostConfiguration({
        ...input,
        activeAliases: [
          {
            workspaceId: "other",
            projectId: "other",
            teamId: "other",
            botUserId: "other",
            channelIds: [scope.channelId],
          },
        ],
      }),
    ).toThrow();
  });
});
