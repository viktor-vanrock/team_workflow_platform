import { describe, expect, it } from "vitest";

import { generateDevMattermostMembershipEvidence } from "../../../tools/deploy/dev-mattermost-membership-evidence.mts";

const input = {
  env: {
    AWP_ENVIRONMENT: "NON_PROD",
    AWP_SUPERADMIN_ENVIRONMENT: "dev",
    AWP_DEV_MATTERMOST_ENABLED: "true",
  },
  workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c",
  projectId: "014a1180-bd9d-4904-9b77-91e917967aaa",
  channelId: "knqa7tsun7fht8stxzh6zifa9o",
  recordedAt: "2026-12-16T00:00:00.000Z",
};

describe("dev Mattermost membership evidence", () => {
  it("records a service assertion, not API verification or human acceptance", () => {
    const evidence = generateDevMattermostMembershipEvidence(input);
    expect(evidence.document).toMatchObject({
      attestedBy: "SERVICE",
      verificationMethod: "OPERATOR_MANUAL",
      apiVerified: false,
      humanAcceptance: false,
      assertion:
        "членство бота в канале проверено оператором вручную в день записи, worker это не проверяет",
      recordedAt: input.recordedAt,
    });
    expect(evidence.hash).toMatch(/^sha256:[a-f0-9]{64}$/u);
    expect(generateDevMattermostMembershipEvidence(input)).toEqual(evidence);
  });

  it("rejects missing flags, other scopes and invalid dates", () => {
    for (const flag of Object.keys(input.env))
      expect(() =>
        generateDevMattermostMembershipEvidence({
          ...input,
          env: { ...input.env, [flag]: undefined },
        }),
      ).toThrow("DEV_MATTERMOST_MEMBERSHIP_SCOPE_DENIED");
    for (const override of [
      { workspaceId: "other" },
      { projectId: "other" },
      { channelId: "other" },
    ])
      expect(() => generateDevMattermostMembershipEvidence({ ...input, ...override })).toThrow(
        "DEV_MATTERMOST_MEMBERSHIP_SCOPE_DENIED",
      );
    expect(() =>
      generateDevMattermostMembershipEvidence({ ...input, recordedAt: "unknown" }),
    ).toThrow("DEV_MATTERMOST_MEMBERSHIP_DATE_INVALID");
  });
});
