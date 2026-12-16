import { describe, expect, it } from "vitest";

import {
  devMattermostChannelId,
  devMattermostCredentialField,
  devMattermostEnabled,
  devMattermostEndpoint,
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
  });
});
