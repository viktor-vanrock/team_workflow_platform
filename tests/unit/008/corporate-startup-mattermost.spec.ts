import { describe, expect, it } from "vitest";

import { createCorporateStartupComposition } from "../../../packages/runtime-composition/src/pilot/corporate-startup-composition.ts";

const env = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_DEV_MATTERMOST_ENABLED: "true",
};
const scope = {
  workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c",
  projectIds: ["014a1180-bd9d-4904-9b77-91e917967aaa"],
};
const origin = "https://mm.sberdevices.ru";

function composition(flags = env, override: Record<string, unknown> = {}, routePath = "/api/v4/posts") {
  const deployment = {
    ...scope,
    ...override,
    imageDigest: "digest",
    endpoints: [
      { purpose: "mattermost", url: origin },
      { purpose: "browser", url: "https://example.test" },
      { purpose: "callback", url: "https://example.test/api/v1/auth/callback" },
    ],
  };
  return createCorporateStartupComposition({
    environment: { profile: "non-local", deployment } as never,
    imageDigest: "digest",
    policyValidation: { component: "worker", env: flags },
    network: { policy: { endpoints: [{ origin, routes: [{
      path: routePath, match: "EXACT", methods: ["POST"], queryKeys: [],
    }] }] } } as never,
  });
}

describe("dev Mattermost startup endpoint", () => {
  it("authorizes the only published POST route without adding a root route", () => {
    expect(composition().startup.requests).toEqual([
      { purpose: "mattermost", url: `${origin}/api/v4/posts`, method: "POST" },
    ]);
  });
  it.each([
    { ...env, AWP_ENVIRONMENT: "PROD" },
    { ...env, AWP_SUPERADMIN_ENVIRONMENT: "prod" },
    { ...env, AWP_DEV_MATTERMOST_ENABLED: "false" },
  ])("does not reinterpret the endpoint without each dev flag", (flags) => {
    expect(() => composition(flags)).toThrow("CORPORATE_STARTUP_ENDPOINT_DENIED");
  });
  it("rejects a foreign or multi-project scope and a different route", () => {
    expect(() => composition(env, { projectIds: ["foreign"] })).toThrow("CORPORATE_STARTUP_ENDPOINT_DENIED");
    expect(() => composition(env, { projectIds: [...scope.projectIds, "foreign"] })).toThrow("CORPORATE_STARTUP_ENDPOINT_DENIED");
    expect(() => composition(env, {}, "/api/v4/users")).toThrow("CORPORATE_STARTUP_ENDPOINT_DENIED");
  });
});
