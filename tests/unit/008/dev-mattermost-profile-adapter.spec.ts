import { describe, expect, it } from "vitest";

import { mattermostConnectorManifest } from "../../../packages/connector-mattermost/src/manifest.ts";
import { resolveDevMattermostProfileAdapter } from "../../../tools/deploy/dev-mattermost-profile-adapter.mts";

const input = {
  env: {
    AWP_ENVIRONMENT: "NON_PROD",
    AWP_SUPERADMIN_ENVIRONMENT: "dev",
    AWP_DEV_MATTERMOST_ENABLED: "true",
  },
  workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c",
  projectId: "014a1180-bd9d-4904-9b77-91e917967aaa",
  channelId: "knqa7tsun7fht8stxzh6zifa9o",
  manifestFamily: "mattermost-v4",
};

describe("dev profile adapter mapping", () => {
  it("maps exactly the declared manifest family to the profile family", () => {
    expect(mattermostConnectorManifest.adapterFamilies).toContain(input.manifestFamily);
    expect(mattermostConnectorManifest.metadata.version).toBe("1.0.0");
    expect(resolveDevMattermostProfileAdapter(input)).toEqual({
      adapterFamily: "mattermost-rest-v4",
      adapterVersion: "1.0.0",
    });
  });

  it("rejects other families, channels and missing flags", () => {
    for (const manifestFamily of ["", "mattermost-rest-v4", "mattermost-v5", "unknown"])
      expect(() => resolveDevMattermostProfileAdapter({ ...input, manifestFamily })).toThrow(
        "DEV_MATTERMOST_ADAPTER_FAMILY_DENIED",
      );
    for (const flag of Object.keys(input.env))
      expect(() =>
        resolveDevMattermostProfileAdapter({ ...input, env: { ...input.env, [flag]: undefined } }),
      ).toThrow("DEV_MATTERMOST_ADAPTER_SCOPE_DENIED");
    for (const override of [
      { workspaceId: "other" },
      { projectId: "other" },
      { channelId: "other" },
    ])
      expect(() => resolveDevMattermostProfileAdapter({ ...input, ...override })).toThrow(
        "DEV_MATTERMOST_ADAPTER_SCOPE_DENIED",
      );
  });
});
