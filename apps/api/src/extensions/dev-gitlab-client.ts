import { pilotContentHash } from "@awp/platform-core";
import { secretAllowedUseHash,VaultSecretResolver } from "@awp/runtime-composition";

import { searchDevGitLab } from "./dev-gitlab-search.ts";
import { createDevGitLabTransport } from "./dev-gitlab-transport.ts";

type CorporateConnectors = ReturnType<typeof import("@awp/runtime-composition").createCorporateVaultConnectorFactories>;

export function createDevGitLabClient(
  env: NodeJS.ProcessEnv,
  scope: { workspaceId: string; projectId: string },
  connectors: CorporateConnectors,
) {
  const entries = connectors.bindings.filter(({ binding }) => binding.provider === "GITLAB" &&
    binding.workspaceId === scope.workspaceId && binding.projectId === scope.projectId &&
    binding.ref.id === "0f8d6676-95bd-4fc2-bda8-bf6d9f149304");
  if (entries.length !== 1) throw new Error("DEV_GITLAB_DENIED");
  const entry = entries[0]!;
  const credentials = entry.credentials.filter(({ mapping }) => mapping.use.purpose === "CONNECTOR_READ");
  if (entry.credentials.length !== 1 || credentials.length !== 1 ||
    credentials[0]!.authentication !== "GITLAB_PRIVATE_TOKEN" ||
    credentials[0]!.mapping.field !== "GITLAB_TOKEN" ||
    credentials[0]!.mapping.mount !== "rndml" ||
    credentials[0]!.mapping.path !== "team-workflow-platform/workspace" ||
    credentials[0]!.mapping.secretRef !== "secretref://dev/gitlab-read")
    throw new Error("DEV_GITLAB_DENIED");
  const mapping = credentials[0]!.mapping;
  if (pilotContentHash(mapping.use) !== pilotContentHash({
    ...scope, servicePrincipalId: entry.binding.servicePrincipalId, purpose: "CONNECTOR_READ",
    profileRef: entry.binding.profileRef, connectionRef: entry.binding.connectionRef,
    policyRef: entry.binding.policyRef,
  })) throw new Error("DEV_GITLAB_DENIED");
  const resolver = new VaultSecretResolver(connectors.vault, mapping.use, [mapping],
    connectors.secretAuthorization, Date.now, { component: "api", env });
  const fetcher = createDevGitLabTransport(env, scope, async (input, init = {}) => {
    const signal = init.signal ?? AbortSignal.timeout(5000);
    if (!(await connectors.authority.authorize(entry.binding, "CONNECTOR_READ", signal)))
      throw new Error("DEV_GITLAB_DENIED");
    const lease = await resolver.resolve(mapping.secretRef, secretAllowedUseHash(mapping), signal);
    const deadline = Date.parse(String(lease.metadata.expiresAt));
    const material = lease.withMaterial(new Date(), (bytes) => Buffer.from(bytes));
    try {
      if (signal.aborted || deadline <= Date.now() ||
        !(await connectors.authority.authorize(entry.binding, "CONNECTOR_READ", signal)) ||
        !(await connectors.secretAuthorization.authorize(mapping.use, mapping, signal)) ||
        !connectors.secretAuthorization.isCurrent(mapping.use, mapping))
        throw new Error("DEV_GITLAB_DENIED");
      const headers = new Headers(init.headers);
      headers.set("PRIVATE-TOKEN", material.toString("utf8"));
      const response = await connectors.network.fetch(input, { ...init, headers,
        signal: AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))]) });
      if (deadline <= Date.now() || !(await connectors.authority.authorize(entry.binding, "CONNECTOR_READ", signal)) ||
        !(await connectors.secretAuthorization.authorize(mapping.use, mapping, signal)))
        throw new Error("DEV_GITLAB_DENIED");
      return response;
    } finally {
      material.fill(0);
    }
  });
  return (input: string, signal: AbortSignal) => searchDevGitLab(fetcher, input, signal);
}
