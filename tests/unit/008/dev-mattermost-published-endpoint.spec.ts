import { describe, expect, it } from "vitest";

import { publishedConnectorEndpoint } from "../../../packages/runtime-composition/src/pilot/published-deployment-references.ts";

const scope = {
  workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c",
  projectId: "014a1180-bd9d-4904-9b77-91e917967aaa",
};
const env = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_DEV_MATTERMOST_ENABLED: "true",
};

describe("demo Mattermost published connection endpoint", () => {
  const connection = { endpoint: "https://mm.sberdevices.ru" };
  it("uses the immutable connection endpoint in the explicit demo scope", () => {
    expect(publishedConnectorEndpoint(connection, "mattermost", scope, { env })).toBe(
      connection.endpoint,
    );
  });
  it("rejects another endpoint even in the demo scope", () => {
    expect(
      publishedConnectorEndpoint({ endpoint: "https://other.example" }, "mattermost", scope, {
        env,
      }),
    ).toBeUndefined();
  });
  it.each([
    { env: { ...env, AWP_ENVIRONMENT: "PROD" }, scope, provider: "mattermost" },
    { env: { ...env, AWP_SUPERADMIN_ENVIRONMENT: "prod" }, scope, provider: "mattermost" },
    { env: { ...env, AWP_DEV_MATTERMOST_ENABLED: "false" }, scope, provider: "mattermost" },
    { env, scope: { ...scope, projectId: "foreign" }, provider: "mattermost" },
    { env, scope, provider: "jira" },
  ])("retains the existing lookup outside the demo scope", (options) => {
    expect(
      publishedConnectorEndpoint(connection, options.provider, options.scope, { env: options.env }),
    ).toBeUndefined();
  });
});
