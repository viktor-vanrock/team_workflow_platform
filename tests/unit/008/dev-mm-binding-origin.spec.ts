import { expect, it } from "vitest";

import { devMmBindingBrowserOrigin } from "../../../packages/runtime-composition/src/mattermost/dev-mm-binding-origin.ts";
import { devQaProjectId, devQaWorkspaceId } from "../../../packages/runtime-composition/src/pilot/dev-qa-config.ts";

const origin = "https://workflow-platform.dev.sberdevices.ru";
const env = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_DEV_MATTERMOST_ENABLED: "true",
  AWP_DEV_HERMES_MM_POLLING_ENABLED: "true",
};
const deployment = {
  environmentScope: "NON_PROD" as const,
  workspaceId: devQaWorkspaceId,
  projectIds: [devQaProjectId],
  endpoints: [{ purpose: "browser", url: origin, allowedOrigin: origin }],
};

it("accepts only the exact published demo browser origin", () => {
  expect(devMmBindingBrowserOrigin(env, "worker", deployment)).toBe(origin);
  for (const url of [
    "http://workflow-platform.dev.sberdevices.ru",
    `${origin}/`,
    `${origin}.example.org`,
    `${origin}?next=elsewhere`,
    "https://user@workflow-platform.dev.sberdevices.ru",
  ])
    expect(() =>
      devMmBindingBrowserOrigin(env, "worker", {
        ...deployment,
        endpoints: [{ purpose: "browser", url, allowedOrigin: origin }],
      }),
    ).toThrow("DEV_MM_BINDING_ORIGIN_DENIED");
  expect(() =>
    devMmBindingBrowserOrigin(env, "worker", {
      ...deployment,
      endpoints: [...deployment.endpoints, ...deployment.endpoints],
    }),
  ).toThrow("DEV_MM_BINDING_ORIGIN_DENIED");
  expect(() =>
    devMmBindingBrowserOrigin(env, "worker", {
      ...deployment,
      endpoints: [{ purpose: "browser", url: origin, allowedOrigin: "https://example.org" }],
    }),
  ).toThrow("DEV_MM_BINDING_ORIGIN_DENIED");
});

it("fails closed for every gate, component and deployment scope", () => {
  for (const key of Object.keys(env))
    expect(() =>
      devMmBindingBrowserOrigin({ ...env, [key]: "false" }, "worker", deployment),
    ).toThrow("DEV_MM_BINDING_ORIGIN_DENIED");
  expect(() => devMmBindingBrowserOrigin(env, "api", deployment)).toThrow();
  expect(() =>
    devMmBindingBrowserOrigin(env, "worker", { ...deployment, workspaceId: "other" }),
  ).toThrow();
  expect(() =>
    devMmBindingBrowserOrigin(env, "worker", {
      ...deployment,
      projectIds: [devQaProjectId, "other"],
    }),
  ).toThrow();
  expect(() =>
    devMmBindingBrowserOrigin(env, "worker", { ...deployment, endpoints: [] }),
  ).toThrow();
});
