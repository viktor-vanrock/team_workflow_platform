import { describe, expect, it } from "vitest";

import { devMattermostEndpoint } from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { PinnedNetworkTransport } from "../../../packages/runtime-composition/src/pilot/network-policy.ts";

describe("demo Mattermost network boundary", () => {
  const endpoint = devMattermostEndpoint();
  const policy = {
    ref: { id: "qa-jira-network", version: 2, contentHash: `sha256:${"a".repeat(64)}` },
    mode: "CORPORATE", validUntil: "2099-01-01T00:00:00.000Z", deadlineMs: 10_000,
    maximumRequestBytes: 65_536, maximumResponseBytes: 65_536, endpoints: [endpoint],
  } as const;
  const network = () => new PinnedNetworkTransport(policy, { resolve: async () => ["172.20.10.109"] });

  it("denies other Mattermost origins, methods, paths and query strings", async () => {
    const transport = network();
    expect(await transport.authorizeEndpoint("https://mm.sberdevices.ru/api/v4/posts", "POST")).toBe(true);
    for (const [url, method] of [
      ["https://other.example/api/v4/posts", "POST"],
      ["https://mm.sberdevices.ru/api/v4/posts", "GET"],
      ["https://mm.sberdevices.ru/api/v4/channels/direct", "POST"],
      ["https://mm.sberdevices.ru/api/v4/users/me", "POST"],
      ["https://mm.sberdevices.ru/api/v4/posts/other", "POST"],
      ["https://mm.sberdevices.ru/api/v4/posts?token=secret", "POST"],
    ])
      expect(await transport.authorizeEndpoint(url!, method!)).toBe(false);
  });

  it("denies a DNS result outside the pinned address", async () => {
    const transport = new PinnedNetworkTransport(policy, { resolve: async () => ["172.20.10.110"] });
    expect(await transport.authorizeEndpoint("https://mm.sberdevices.ru/api/v4/posts", "POST")).toBe(false);
  });
});
