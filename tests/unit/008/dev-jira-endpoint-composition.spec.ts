import { describe, expect, it } from "vitest";

import { createPilotNonLocalComposition } from "../../../packages/runtime-composition/src/pilot/composition.ts";

describe("non-local connector endpoint agreement", () => {
  it.each([
    { provider: "jira", endpoint: "https://other.example" },
    { provider: "gitlab", endpoint: "https://jira.example" },
  ])("rejects a foreign dev worker binding: $provider $endpoint", ({ provider, endpoint }) => {
    const network = {};
    const deployment = {
      workspaceId: "workspace", projectIds: ["project"],
      compositionKey: "qa-jira-gitlab-mattermost-test",
      connectorBindings: [{ provider: "jira" }],
      endpoints: [{ purpose: "jira", url: "https://jira.example" }],
    };
    const environment = { profile: "non-local", environmentScope: "NON_PROD", externalNetworkMode: "allowlisted", composition: deployment.compositionKey, deployment };
    const options = {
      component: "worker",
      startup: { network, policyValidation: { env: { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" } } },
      connectorFactories: { network, bindings: [{ binding: { workspaceId: "workspace", projectId: "project", mode: "CORPORATE", provider: provider.toUpperCase(), endpoint } }] },
    };
    expect(() => createPilotNonLocalComposition(environment as never, { isInitialized: true } as never, options as never)).toThrow("PILOT_NON_LOCAL_ADAPTER_BINDING_INVALID");
  });

  it.each([
    {
      name: "dev",
      env: {
        AWP_ENVIRONMENT: "NON_PROD",
        AWP_SUPERADMIN_ENVIRONMENT: "dev",
        AWP_QA_WITHOUT_PROVIDERS_DEV: "true",
      },
    },
    { name: "ordinary", env: {} },
  ])(
    "rejects a binding whose endpoint differs from the deployment URL in $name mode",
    ({ env }) => {
      const workspaceId = "workspace";
      const projectId = "project";
      const network = {};
      const providers = ["jira", "gitlab", "mattermost"];
      const deployment = {
        workspaceId,
        projectIds: [projectId],
        compositionKey: "qa-jira-gitlab-mattermost-test",
        connectorBindings: providers.map((provider) => ({ provider })),
        endpoints: providers.map((provider) => ({
          purpose: provider,
          url: `https://${provider}.example.test`,
        })),
      };
      const bindings = providers.map((provider) => ({
        binding: {
          workspaceId,
          projectId,
          mode: "CORPORATE",
          provider: provider.toUpperCase(),
          endpoint:
            provider === "jira"
              ? "https://jira.example.test/different"
              : `https://${provider}.example.test`,
        },
      }));
      const environment = {
        profile: "non-local",
        environmentScope: "NON_PROD",
        externalNetworkMode: "allowlisted",
        deployment,
        composition: deployment.compositionKey,
      };
      const options = {
        component: "api",
        startup: { network, policyValidation: { env } },
        connectorFactories: { network, bindings },
      };
      expect(() =>
        createPilotNonLocalComposition(
          environment as never,
          { isInitialized: true } as never,
          options as never,
        ),
      ).toThrow("PILOT_NON_LOCAL_ADAPTER_BINDING_INVALID");
    },
  );
});
