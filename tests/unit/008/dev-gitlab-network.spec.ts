import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { pilotContentHash } from "../../../packages/platform-core/src/index.ts";
import { finalizeWorkspaceIdentityPolicy } from "../../../packages/runtime-composition/src/bootstrap/workspace-identity-policy.ts";
import { loadWorkspaceInstallationConfig } from "../../../packages/runtime-composition/src/bootstrap/workspace-installation.ts";
import {
  devGitLabEnabled,
  devGitLabEndpoint,
} from "../../../packages/runtime-composition/src/pilot/dev-gitlab-network.ts";
import { publishedConnectorEndpoint } from "../../../packages/runtime-composition/src/pilot/published-deployment-references.ts";
import { generateDevGitLabNetworkPolicy } from "../../../tools/deploy/dev-gitlab-network-bootstrap.mts";

describe("dev GitLab network policy", () => {
  const env = {
    AWP_ENVIRONMENT: "NON_PROD",
    AWP_SUPERADMIN_ENVIRONMENT: "dev",
    AWP_DEV_GITLAB_ENABLED: "true",
  };
  const scope = {
    workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c",
    projectId: "014a1180-bd9d-4904-9b77-91e917967aaa",
  };
  it("requires each flag and exact scope", () => {
    expect(devGitLabEnabled(env, scope)).toBe(true);
    for (const key of Object.keys(env))
      expect(devGitLabEnabled({ ...env, [key]: undefined }, scope)).toBe(false);
    expect(devGitLabEnabled(env, { ...scope, workspaceId: "other" })).toBe(false);
    expect(devGitLabEnabled(env, { ...scope, projectId: "other" })).toBe(false);
  });
  it("allows only GET and the configured GitLab origin and address", () => {
    const endpoint = devGitLabEndpoint();
    expect(endpoint.origin).toBe("https://git.sberdevices.ru");
    expect(endpoint.addressRanges).toEqual(["10.135.255.199/32"]);
    expect(endpoint.routes.map((route) => route.match)).toEqual(["EXACT", "PREFIX"]);
    expect(
      endpoint.routes.every((route) => route.methods.length === 1 && route.methods[0] === "GET"),
    ).toBe(true);
  });
  it("accepts the published endpoint only for the gated demo scope", () => {
    const connection = { endpoint: "https://git.sberdevices.ru" };
    expect(publishedConnectorEndpoint(connection, "gitlab", scope, { env })).toBe(
      connection.endpoint,
    );
    expect(
      publishedConnectorEndpoint({ endpoint: "https://other.test" }, "gitlab", scope, { env }),
    ).toBeUndefined();
    for (const key of Object.keys(env))
      expect(
        publishedConnectorEndpoint(connection, "gitlab", scope, {
          env: { ...env, [key]: undefined },
        }),
      ).toBeUndefined();
    expect(
      publishedConnectorEndpoint(connection, "gitlab", { ...scope, projectId: "other" }, { env }),
    ).toBeUndefined();
  });
  it("adds the GitLab policy to Jira and optionally Mattermost only with the flags", () => {
    const directory = mkdtempSync(join(tmpdir(), "awp-gitlab-network-"));
    try {
      const path = join(directory, "workspace.json");
      const config = loadWorkspaceInstallationConfig({
        AWP_WORKSPACE_CONFIG_PATH: "infra/deploy/workspace.config.example.json",
      });
      writeFileSync(path, JSON.stringify(finalizeWorkspaceIdentityPolicy({
        ...config,
        network: { ...config.network, validUntil: new Date(Date.now() + 3_600_000).toISOString() },
      })));
      const configEnv = {
        ...env,
        AWP_QA_WITHOUT_PROVIDERS_DEV: "true",
        AWP_WORKSPACE_CONFIG_PATH: path,
        AWP_DEV_BOOTSTRAP_SSO_CIDRS: "192.0.2.1/32",
        AWP_DEV_BOOTSTRAP_VAULT_CIDRS: "172.18.0.143/32",
      };
      const jira = generateDevGitLabNetworkPolicy(configEnv, false);
      const combined = generateDevGitLabNetworkPolicy({ ...configEnv, AWP_DEV_MATTERMOST_ENABLED: "true" }, true);
      expect(jira.ref.id).not.toBe(combined.ref.id);
      for (const policy of [jira, combined]) {
        expect(policy.ref.contentHash).toBe(pilotContentHash(policy.document));
        expect(policy.document.endpoints).toContainEqual(devGitLabEndpoint());
        expect(policy.document.endpoints.some((entry) => entry.origin === "https://tasks.sberdevices.ru")).toBe(true);
      }
      expect(jira.document.endpoints.some((entry) => entry.origin === "https://mm.sberdevices.ru")).toBe(false);
      expect(combined.document.endpoints.some((entry) => entry.origin === "https://mm.sberdevices.ru")).toBe(true);
      for (const key of Object.keys(env))
        expect(() => generateDevGitLabNetworkPolicy({ ...configEnv, [key]: undefined }, false)).toThrow();
      expect(() => generateDevGitLabNetworkPolicy(configEnv, true)).toThrow();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
