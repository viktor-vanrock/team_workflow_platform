import { randomUUID } from "node:crypto";

import type { RuntimeEnvironment } from "../config/environment.ts";
import { devMattermostEnabled, devMattermostEndpoint } from "../mattermost/dev-mattermost-policy.ts";
import { createCorporateVaultConnectorFactories } from "../security/corporate-vault-connectors.ts";
import type { PilotNonLocalCompositionOptions } from "./composition.ts";
import type { DeploymentPolicyValidationOptions } from "./deployment-config.ts";
import { devGitLabEnabled, devGitLabEndpoint } from "./dev-gitlab-network.ts";
import type { PinnedNetworkTransport } from "./network-policy.ts";

/** Build API startup from the same published network and connector configuration. */
export function createCorporateStartupComposition(
  input: Readonly<{
    environment: RuntimeEnvironment;
    network: PinnedNetworkTransport;
    connectors?: ReturnType<typeof createCorporateVaultConnectorFactories>;
    imageDigest: string;
    leaseMs?: number;
    validationDeadlineMs?: number;
    policyValidation?: DeploymentPolicyValidationOptions;
  }>,
): Omit<PilotNonLocalCompositionOptions, "component"> {
  const deployment = input.environment.deployment;
  if (
    !deployment ||
    input.environment.profile !== "non-local" ||
    input.imageDigest !== deployment.imageDigest ||
    (input.connectors && input.connectors.network !== input.network)
  )
    throw new Error("CORPORATE_STARTUP_CONFIGURATION_INVALID");
  const requests = deployment.endpoints
    .filter((endpoint) => !["browser", "callback"].includes(endpoint.purpose))
    .map((endpoint) => {
      const demoMattermost = endpoint.purpose === "mattermost" &&
        deployment.projectIds.length === 1 &&
        devMattermostEnabled(input.policyValidation?.env ?? {}, {
          workspaceId: deployment.workspaceId, projectId: deployment.projectIds[0]!,
        }) && endpoint.url === devMattermostEndpoint().origin;
      const demoGitLab = endpoint.purpose === "gitlab" && deployment.projectIds.length === 1 &&
        devGitLabEnabled(input.policyValidation?.env ?? {}, { workspaceId: deployment.workspaceId, projectId: deployment.projectIds[0]! }) &&
        endpoint.url === devGitLabEndpoint().origin;
      const url = new URL(demoMattermost ? `${endpoint.url}/api/v4/posts` : demoGitLab ? `${endpoint.url}/api/v4/projects/141564/merge_requests` : endpoint.url);
      const policy = input.network.policy.endpoints.find((entry) => entry.origin === url.origin);
      const matching =
        policy?.routes.filter(
          (route) =>
            (route.match === "EXACT"
              ? route.path === url.pathname
              : url.pathname.startsWith(route.path)) &&
            [...url.searchParams.keys()].every((key) => route.queryKeys.includes(key)),
        ) ?? [];
      const methods = [...new Set(matching.flatMap((route) => route.methods))].sort();
      if (!methods.length) throw new Error("CORPORATE_STARTUP_ENDPOINT_DENIED");
      return { purpose: endpoint.purpose, url: demoMattermost || demoGitLab ? url.href : endpoint.url, method: methods[0]! };
    });
  const browser = deployment.endpoints.find((endpoint) => endpoint.purpose === "browser");
  const callback = deployment.endpoints.find((endpoint) => endpoint.purpose === "callback");
  if (!browser || !callback) throw new Error("CORPORATE_STARTUP_CONFIGURATION_INVALID");
  return {
    startup: {
      instanceId: randomUUID(),
      imageDigest: input.imageDigest,
      leaseMs: input.leaseMs ?? 15_000,
      validationDeadlineMs: input.validationDeadlineMs ?? 5000,
      ...(input.policyValidation ? { policyValidation: input.policyValidation } : {}),
      network: input.network,
      requests,
      browser: {
        origin: browser.url,
        callbackUrl: callback.url,
        identityPolicyRef: deployment.identityPolicyRef,
      },
    },
    ...(input.connectors
      ? {
          connectorFactories: {
            network: input.network,
            vault: input.connectors.vault,
            authority: input.connectors.authority,
            secretAuthorization: input.connectors.secretAuthorization,
            bindings: input.connectors.bindings,
          },
        }
      : {}),
  };
}
