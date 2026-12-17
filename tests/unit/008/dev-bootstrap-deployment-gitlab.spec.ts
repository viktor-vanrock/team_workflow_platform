import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { finalizeWorkspaceIdentityPolicy } from "../../../packages/runtime-composition/src/bootstrap/workspace-identity-policy.ts";
import { loadWorkspaceInstallationConfig } from "../../../packages/runtime-composition/src/bootstrap/workspace-installation.ts";
import { createCorporateStartupComposition } from "../../../packages/runtime-composition/src/pilot/corporate-startup-composition.ts";
import { type OutboundNetworkPolicy, PinnedNetworkTransport } from "../../../packages/runtime-composition/src/pilot/network-policy.ts";
import { DeploymentStartup } from "../../../packages/runtime-composition/src/pilot/startup.ts";
import { generateDevBootstrapDeployment } from "../../../tools/deploy/dev-bootstrap-deployment.mts";

describe("dev GitLab deployment", () => {
  it("gates GitLab and keeps Jira and Mattermost combinations intact", () => {
    const directory = mkdtempSync(join(tmpdir(), "awp-gitlab-deployment-"));
    try {
      const path = join(directory, "workspace.json");
      const original = loadWorkspaceInstallationConfig({ AWP_WORKSPACE_CONFIG_PATH: "infra/deploy/workspace.config.example.json" });
      writeFileSync(path, JSON.stringify(finalizeWorkspaceIdentityPolicy({ ...original,
        tokens: { ...original.tokens, issuer: "https://sso.sberdevices.ru/realms/sberdevices" },
        session: { ...original.session, browserOrigin: "https://workflow-platform.dev.sberdevices.ru", callbackUrl: "https://workflow-platform.dev.sberdevices.ru/api/v1/auth/callback" },
        network: { ...original.network, validUntil: new Date(Date.now() + 3_600_000).toISOString() },
      })));
      const env = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev", AWP_QA_WITHOUT_PROVIDERS_DEV: "true", AWP_DEV_GITLAB_ENABLED: "true", AWP_WORKSPACE_CONFIG_PATH: path,
        AWP_DEV_BOOTSTRAP_SSO_CIDRS: "192.0.2.1/32", AWP_DEV_BOOTSTRAP_VAULT_CIDRS: "172.18.0.143/32", AWP_RUNTIME_IMAGE_DIGEST: `sha256:${"a".repeat(64)}` };
      const ref = (id: string) => ({ id, version: 1, contentHash: `sha256:${"a".repeat(64)}` as const });
      const jira = { ref: ref("qa-jira-binding"), document: { provider: "jira" }, validUntil: new Date(Date.now() + 3_600_000).toISOString() } as never;
      const gitlab = { ref: ref("qa-gitlab-read-binding"), document: { provider: "gitlab" }, validUntil: new Date(Date.now() + 3_600_000).toISOString() } as never;
      const mattermost = { ref: ref("qa-mattermost-binding"), document: { provider: "mattermost" }, validUntil: new Date(Date.now() + 3_600_000).toISOString() } as never;
      const previous = generateDevBootstrapDeployment(env, jira);
      expect(previous.deployment.connectorBindings.map((entry) => entry.provider)).toEqual(["jira"]);
      for (const withMattermost of [false, true]) {
        const currentEnv = withMattermost ? { ...env, AWP_DEV_MATTERMOST_ENABLED: "true" } : env;
        const current = generateDevBootstrapDeployment(currentEnv, jira, withMattermost ? mattermost : undefined, gitlab);
        expect(current.deployment.connectorBindings.map((entry) => entry.provider)).toEqual(withMattermost ? ["jira", "mattermost", "gitlab"] : ["jira", "gitlab"]);
        const publication = current.policies.find((policy) => policy.kind === "NETWORK_POLICY")!;
        const network = new PinnedNetworkTransport({ ...publication.document, ref: publication.ref } as OutboundNetworkPolicy);
        const composition = createCorporateStartupComposition({ environment: { profile: "non-local", deployment: current.deployment } as never,
          imageDigest: env.AWP_RUNTIME_IMAGE_DIGEST, network, policyValidation: { component: "worker", env: currentEnv } });
        expect(() => new DeploymentStartup({} as never, { ...composition.startup, policy: current.deployment, component: "worker",
          references: { assertCurrent: async () => ({ validUntil: publication.validUntil }) } })).not.toThrow();
      }
      for (const key of ["AWP_ENVIRONMENT", "AWP_SUPERADMIN_ENVIRONMENT", "AWP_DEV_GITLAB_ENABLED"])
        expect(() => generateDevBootstrapDeployment({ ...env, [key]: undefined }, jira, undefined, gitlab)).toThrow();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
