import { describe, expect, it } from "vitest";

import {
  devMattermostBotUserId,
  devMattermostBotUsername,
  devMattermostChannelId,
  devMattermostCredentialField,
  devMattermostCredentialIdentityFingerprint,
  devMattermostEnabled,
  devMattermostEndpoint,
  devMattermostNotificationLimits,
  devMattermostServerVersionRange,
  devMattermostTeamId,
} from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";

const scope = {
  workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c",
  projectId: "014a1180-bd9d-4904-9b77-91e917967aaa",
};
const env = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_DEV_MATTERMOST_ENABLED: "true",
};

describe("dev Mattermost policy", () => {
  it("requires explicit opt-in, both dev flags, and the demo scope", () => {
    expect(devMattermostEnabled(env, scope)).toBe(true);
    for (const overrides of [
      { AWP_ENVIRONMENT: undefined },
      { AWP_SUPERADMIN_ENVIRONMENT: undefined },
      { AWP_DEV_MATTERMOST_ENABLED: undefined },
      { AWP_DEV_MATTERMOST_ENABLED: "false" },
    ])
      expect(devMattermostEnabled({ ...env, ...overrides }, scope)).toBe(false);
    expect(devMattermostEnabled(env, { ...scope, projectId: "other" })).toBe(false);
    expect(devMattermostEnabled(env, { ...scope, workspaceId: "other" })).toBe(false);
  });

  it("limits Mattermost to the fixed origin, address, post endpoint and credential field", () => {
    expect(devMattermostEndpoint()).toEqual({
      origin: "https://mm.sberdevices.ru",
      addressRanges: ["172.20.10.109/32"],
      routes: [{ path: "/api/v4/posts", match: "EXACT", methods: ["POST"], queryKeys: [] }],
    });
    expect(devMattermostChannelId).toBe("knqa7tsun7fht8stxzh6zifa9o");
    expect(devMattermostCredentialField).toBe("MATTERMOST_BOT_TOKEN");
    expect(devMattermostTeamId).toBe("auo8bm3x37bytxx1e3temen9fe");
    expect(devMattermostBotUserId).toBe("19f3tquumty7f8k1tdo6wu845o");
    expect(devMattermostBotUsername).toBe("awp-bot");
    expect(devMattermostServerVersionRange).toBe(">=10.3.5 <11.0.0");
    expect(devMattermostNotificationLimits).toEqual({
      channelKind: "PRIVATE",
      classificationCeiling: "INTERNAL",
      audience: "QA_PROJECT_MEMBERS",
      requestTimeoutMs: 10_000,
      maxAttempts: 1,
      baseBackoffMs: 1,
      maxBackoffMs: 1,
      honorRetryAfter: true,
      maxRequestsPerMinute: 10,
      maxMessageCharacters: 512,
      mentionMode: "NONE",
      messageExpirySeconds: 900,
    });
    expect(devMattermostCredentialIdentityFingerprint()).toBe(
      "sha256:825061641018dd1aff67734874257a6e752b1a80e0ddece3c08e08997025bc9b",
    );
  });
});
