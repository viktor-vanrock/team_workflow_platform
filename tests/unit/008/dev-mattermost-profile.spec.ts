import { describe, expect, it } from "vitest";

import { pilotContentHash } from "../../../packages/platform-core/src/index.ts";
import { resolveCorporateMattermostChannel } from "../../../packages/runtime-composition/src/mattermost/corporate-channel.ts";
import { generateDevMattermostMembershipEvidence } from "../../../tools/deploy/dev-mattermost-membership-evidence.mts";
import { generateDevMattermostProfile } from "../../../tools/deploy/dev-mattermost-profile.mts";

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
  connectionRef: { id: "connection", version: 1, digest: `sha256:${"a".repeat(64)}` as const },
  evidence: generateDevMattermostMembershipEvidence({
    env,
    ...scope,
    recordedAt: "2026-12-16T00:00:00.000Z",
  }),
  activeAliases: [],
};

describe("dev Mattermost profile generation", () => {
  it("pins the agreed channel, evidence, template and one-attempt policy", () => {
    const profile = generateDevMattermostProfile(input);
    const { profileDigest, ...semantic } = profile;
    expect(profileDigest).toBe(pilotContentHash(semantic));
    expect(generateDevMattermostProfile(input)).toEqual(profile);
    expect(profile).toMatchObject({
      serverCompatibility: {
        adapterFamily: "mattermost-rest-v4",
        adapterVersion: "1.0.0",
        serverVersionRange: ">=10.3.5 <11.0.0",
        apiFamily: "v4",
      },
      bot: { membershipEvidenceHash: input.evidence.hash },
      channelBindings: [
        { channelId: scope.channelId, audience: "QA_PROJECT_MEMBERS", channelKind: "PRIVATE" },
      ],
      notificationPolicy: {
        maxAttempts: 1,
        requestTimeoutMs: 10_000,
        maxRequestsPerMinute: 10,
        messageExpirySeconds: 900,
      },
      reconciliationMode: "NONE_AMBIGUOUS",
    });
    expect(profile.templates[0]).toMatchObject({ templateRef: "dev.jira.created@1" });
  });

  it("rejects missing opt-in, a foreign scope, tampered evidence and active aliases", () => {
    for (const flag of Object.keys(env))
      expect(() =>
        generateDevMattermostProfile({ ...input, env: { ...env, [flag]: undefined } }),
      ).toThrow();
    for (const override of [
      { workspaceId: "foreign" },
      { projectId: "foreign" },
      { channelId: "foreign" },
    ])
      expect(() => generateDevMattermostProfile({ ...input, ...override })).toThrow();
    expect(() =>
      generateDevMattermostProfile({
        ...input,
        evidence: { ...input.evidence, hash: `sha256:${"b".repeat(64)}` },
      }),
    ).toThrow("DEV_MATTERMOST_PROFILE_EVIDENCE_INVALID");
    expect(() =>
      generateDevMattermostProfile({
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
    ).toThrow("MATTERMOST_PROFILE_ACTIVE_ALIAS_CONFLICT");
  });

  it("routes only the fixed dev channel with all opt-in flags", () => {
    const profile = generateDevMattermostProfile(input);
    const request = {
      env,
      ...scope,
      target: { kind: "PROJECT_CHANNEL" as const, purpose: "REQUEST_STATUS" },
      classificationKey: "INTERNAL",
      profile,
    };
    expect(resolveCorporateMattermostChannel(request)).toBe(scope.channelId);
    for (const flag of Object.keys(env))
      expect(() =>
        resolveCorporateMattermostChannel({ ...request, env: { ...env, [flag]: undefined } }),
      ).toThrow("MATTERMOST_CORPORATE_TEMPLATE_REQUIRED");
    for (const change of [
      { channelId: "other" },
      { channelKind: "PUBLIC" },
      { audience: "QA_LEADS" },
      { classificationCeiling: "CONFIDENTIAL" },
    ])
      expect(() =>
        resolveCorporateMattermostChannel({
          ...request,
          profile: {
            ...profile,
            channelBindings: [{ ...profile.channelBindings[0]!, ...change }],
          },
        }),
      ).toThrow("MATTERMOST_CORPORATE_CHANNEL_INVALID");
  });
});
