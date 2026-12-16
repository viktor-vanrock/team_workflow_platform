import { describe, expect, it } from "vitest";

import {
  devMattermostProfileIdentity,
  validateDevMattermostProfile,
} from "../../../packages/connector-mattermost/src/profile/mattermost-profile-validator.ts";
import {
  devQaProjectId,
  devQaWorkspaceId,
} from "../../../packages/runtime-composition/src/pilot/dev-qa-config.ts";

const env = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_DEV_MATTERMOST_ENABLED: "true",
};
const profile = {
  workspaceId: devMattermostProfileIdentity.workspaceId,
  projectId: devMattermostProfileIdentity.projectId,
  teamId: devMattermostProfileIdentity.teamId,
  botUserId: devMattermostProfileIdentity.botUserId,
  channelIds: [devMattermostProfileIdentity.channelId],
};

describe("dev Mattermost profile validation", () => {
  it("accepts only the fixed demo identity without requiring lookup evidence", () => {
    expect(profile.workspaceId).toBe(devQaWorkspaceId);
    expect(profile.projectId).toBe(devQaProjectId);
    expect(validateDevMattermostProfile({ env, profile })).toEqual({
      status: "VALID",
      projectId: devQaProjectId,
      reconciliation: "NONE_AMBIGUOUS",
    });
  });

  it("fails closed without each flag and for another scope", () => {
    for (const overrides of [
      { AWP_ENVIRONMENT: undefined },
      { AWP_SUPERADMIN_ENVIRONMENT: undefined },
      { AWP_DEV_MATTERMOST_ENABLED: undefined },
      { AWP_DEV_MATTERMOST_ENABLED: "false" },
    ])
      expect(() =>
        validateDevMattermostProfile({ env: { ...env, ...overrides }, profile }),
      ).toThrow("MATTERMOST_DEV_PROFILE_SCOPE_DENIED");
    for (const overrides of [{ workspaceId: "foreign" }, { projectId: "foreign" }])
      expect(() =>
        validateDevMattermostProfile({ env, profile: { ...profile, ...overrides } }),
      ).toThrow("MATTERMOST_DEV_PROFILE_SCOPE_DENIED");
  });

  it("rejects a different team, bot, channel and conflicting aliases", () => {
    for (const overrides of [{ teamId: "foreign" }, { botUserId: "foreign" }])
      expect(() =>
        validateDevMattermostProfile({ env, profile: { ...profile, ...overrides } }),
      ).toThrow("MATTERMOST_PROFILE_IDENTITY_MISMATCH");
    for (const channelIds of [[], ["foreign"], [...profile.channelIds, "foreign"]])
      expect(() =>
        validateDevMattermostProfile({ env, profile: { ...profile, channelIds } }),
      ).toThrow("MATTERMOST_PROFILE_CHANNEL_INVALID");
    expect(() =>
      validateDevMattermostProfile({
        env,
        profile,
        activeAliases: [{ ...profile, projectId: "foreign" }],
      }),
    ).toThrow("MATTERMOST_PROFILE_ACTIVE_ALIAS_CONFLICT");
  });
});
