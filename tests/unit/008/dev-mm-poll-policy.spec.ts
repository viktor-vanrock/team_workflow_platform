import { describe, expect, it } from "vitest";

import { devMattermostChannelId } from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import {
  devMmClarificationNetworkPolicy,
  devMmPollingEnabled,
  devMmPollNetworkPolicy,
} from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-policy.ts";
import { PinnedNetworkTransport } from "../../../packages/runtime-composition/src/pilot/network-policy.ts";

const enabled = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_DEV_MATTERMOST_ENABLED: "true",
  AWP_DEV_HERMES_MM_POLLING_ENABLED: "true",
};

describe("dev MM polling policy", () => {
  it("requires every explicit dev gate", () => {
    expect(devMmPollingEnabled(enabled)).toBe(true);
    for (const key of Object.keys(enabled))
      expect(devMmPollingEnabled({ ...enabled, [key]: undefined })).toBe(false);
  });

  it("publishes a separate private-channel network ceiling", async () => {
    const { document, ref } = devMmClarificationNetworkPolicy(new Date(Date.now() + 60_000).toISOString());
    const network = new PinnedNetworkTransport({ ...document, ref }, { resolve: async () => ["172.20.10.109"] });
    const origin = "https://mm.sberdevices.ru";
    expect(ref.id).toBe("dev-mm-clarification-network");
    expect(await network.authorizeEndpoint(`${origin}/api/v4/channels/${"a".repeat(26)}/posts?page=0&per_page=50`, "GET")).toBe(true);
    expect(await network.authorizeEndpoint(`${origin}/api/v4/channels/direct`, "POST")).toBe(true);
    expect(await network.authorizeEndpoint(`${origin}/api/v4/posts`, "POST")).toBe(false);
    expect(await network.authorizeEndpoint(`${origin}/api/v4/users/me`, "GET")).toBe(false);
  });

  it("permits only four exact paths with a restricted query", async () => {
    const { document, ref } = devMmPollNetworkPolicy(new Date(Date.now() + 60_000).toISOString());
    const network = new PinnedNetworkTransport(
      { ...document, ref },
      { resolve: async () => ["172.20.10.109"] },
    );
    const origin = "https://mm.sberdevices.ru";
    for (const [path, method] of [
      [`/api/v4/channels/${devMattermostChannelId}/posts?page=0&per_page=50`, "GET"],
      ["/api/v4/users/me", "GET"],
      ["/api/v4/channels/direct", "POST"],
      ["/api/v4/posts", "POST"],
    ])
      expect(await network.authorizeEndpoint(`${origin}${path}`, method!)).toBe(true);
    for (const [path, method] of [
      ["/api/v4/users/other", "GET"],
      ["/api/v4/channels/other/posts", "GET"],
      [`/api/v4/channels/${devMattermostChannelId}/posts?since=1`, "GET"],
      ["/api/v4/posts", "GET"],
    ])
      expect(await network.authorizeEndpoint(`${origin}${path}`, method!)).toBe(false);
  });
});
