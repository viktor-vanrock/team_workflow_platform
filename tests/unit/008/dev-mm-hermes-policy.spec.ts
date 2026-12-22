import { describe, expect, it } from "vitest";

import { devMmHermesNetworkPolicy } from "../../../packages/runtime-composition/src/mattermost/dev-mm-hermes-policy.ts";
import { PinnedNetworkTransport } from "../../../packages/runtime-composition/src/pilot/network-policy.ts";

const enabled = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED: "true",
};

describe("dev Hermes network policy", () => {
  const { document, ref } = devMmHermesNetworkPolicy(new Date(Date.now() + 60_000).toISOString());
  it("requires each dev gate and permits only the pinned route and address", async () => {
    for (const key of Object.keys(enabled)) {
      expect(() => new PinnedNetworkTransport({ ...document, ref }, {
        devHermesEnv: { ...enabled, [key]: undefined },
      })).toThrow("NETWORK_POLICY_INVALID");
    }
    const transport = new PinnedNetworkTransport({ ...document, ref }, {
      devHermesEnv: enabled, resolve: async () => ["10.203.158.199"],
    });
    expect(await transport.authorizeEndpoint("http://hermes:3020/v1/dev/mm-classify", "POST")).toBe(true);
    expect(await transport.authorizeEndpoint("http://hermes:3020/v1/dev/mm-classify", "GET")).toBe(false);
    expect(await transport.authorizeEndpoint("http://hermes:3020/v1/dev/mm-classify?x=1", "POST")).toBe(false);
    expect(await transport.authorizeEndpoint("http://hermes:3020/v1/project-dialogue", "POST")).toBe(false);
    const wrongAddress = new PinnedNetworkTransport({ ...document, ref }, {
      devHermesEnv: enabled, resolve: async () => ["10.203.158.200"],
    });
    expect(await wrongAddress.authorizeEndpoint("http://hermes:3020/v1/dev/mm-classify", "POST")).toBe(false);
    const altered = structuredClone(document);
    altered.endpoints[0]!.routes[0]!.path = "/v1/project-dialogue";
    expect(() => new PinnedNetworkTransport({ ...altered, ref }, { devHermesEnv: enabled }))
      .toThrow("NETWORK_POLICY_INVALID");
  });
});
