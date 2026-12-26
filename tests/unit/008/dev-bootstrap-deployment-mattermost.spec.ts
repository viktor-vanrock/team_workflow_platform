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
import { previousDevMmCreateDeployment } from "../../../tools/deploy/dev-runtime-bootstrap.mts";

describe("dev deployment Mattermost publication", () => {
  it("preserves Jira-only without the flag and pins Mattermost only with every flag", () => {
    const directory = mkdtempSync(join(tmpdir(), "awp-mm-deployment-"));
    try {
      const path = join(directory, "workspace.json");
      const original = loadWorkspaceInstallationConfig({ AWP_WORKSPACE_CONFIG_PATH: "infra/deploy/workspace.config.example.json" });
      writeFileSync(path, JSON.stringify(finalizeWorkspaceIdentityPolicy({
        ...original,
        tokens: { ...original.tokens, issuer: "https://sso.sberdevices.ru/realms/sberdevices" },
        session: { ...original.session, browserOrigin: "https://workflow-platform.dev.sberdevices.ru", callbackUrl: "https://workflow-platform.dev.sberdevices.ru/api/v1/auth/callback" },
        network: { ...original.network, validUntil: new Date(Date.now() + 3_600_000).toISOString() },
      })));
      const env = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev", AWP_QA_WITHOUT_PROVIDERS_DEV: "true", AWP_WORKSPACE_CONFIG_PATH: path, AWP_DEV_BOOTSTRAP_SSO_CIDRS: "192.0.2.1/32", AWP_DEV_BOOTSTRAP_VAULT_CIDRS: "172.18.0.143/32", AWP_RUNTIME_IMAGE_DIGEST: `sha256:${"a".repeat(64)}` };
      const ref = (id: string) => ({ id, version: 1, contentHash: `sha256:${"a".repeat(64)}` as const });
      const jira = { ref: ref("qa-jira-binding"), document: { provider: "jira" }, validUntil: new Date(Date.now() + 3_600_000).toISOString() } as never;
      const mattermost = { ref: ref("qa-mattermost-binding"), document: { provider: "mattermost" }, validUntil: new Date(Date.now() + 3_600_000).toISOString() } as never;
      const previous = generateDevBootstrapDeployment(env, jira);
      expect(previous.deployment.connectorBindings.map((entry) => entry.provider)).toEqual(["jira"]);
      expect(previous.deployment.networkPolicyRef.version).toBe(2);
      expect(previous.deployment.endpoints.some((entry) => entry.purpose === "mattermost")).toBe(false);
      expect(() => generateDevBootstrapDeployment(env, jira, mattermost)).toThrow("DEV_RUNTIME_BOOTSTRAP_ENVIRONMENT_DENIED");
      const enabled = { ...env, AWP_DEV_MATTERMOST_ENABLED: "true" };
      const current = generateDevBootstrapDeployment(enabled, jira, mattermost);
      expect(current.deployment.connectorBindings.map((entry) => entry.provider)).toEqual(["jira", "mattermost"]);
      const jiraCreate = { ref: ref("mm-jira-create-binding"), document: { provider: "jira" }, validUntil: new Date(Date.now() + 3_600_000).toISOString() } as never;
      expect(() => generateDevBootstrapDeployment(enabled, jira, mattermost, undefined, jiraCreate)).toThrow("DEV_RUNTIME_BOOTSTRAP_ENVIRONMENT_DENIED");
      const withCreate = generateDevBootstrapDeployment({ ...enabled, AWP_DEV_MM_JIRA_CREATE_ENABLED: "true" }, jira, mattermost, undefined, jiraCreate);
      expect(withCreate.deployment.connectorBindings.map((entry) => entry.ref.id)).toEqual(["qa-jira-binding", "mm-jira-create-binding", "qa-mattermost-binding"]);
      expect(withCreate.policies.filter((policy) => policy.kind === "CONNECTOR_BINDING").map((policy) => policy.ref.id)).toEqual(["qa-jira-binding", "qa-mattermost-binding", "mm-jira-create-binding"]);
      expect(previousDevMmCreateDeployment(withCreate.deployment, { ...enabled, AWP_DEV_MM_JIRA_CREATE_ENABLED: "true" })).toEqual(current.deployment);
      expect(previousDevMmCreateDeployment(withCreate.deployment, enabled)).toBeUndefined();
      expect(previousDevMmCreateDeployment(current.deployment, { ...enabled, AWP_DEV_MM_JIRA_CREATE_ENABLED: "true" })).toBeUndefined();
      expect(current.deployment.networkPolicyRef.version).toBe(3);
      expect(current.deployment.endpoints).toContainEqual({ purpose: "mattermost", url: "https://mm.sberdevices.ru", allowedOrigin: "https://mm.sberdevices.ru" });
      const publication = current.policies.find((policy) => policy.kind === "NETWORK_POLICY")!;
      const network = new PinnedNetworkTransport({ ...publication.document, ref: publication.ref } as OutboundNetworkPolicy);
      const composition = createCorporateStartupComposition({
        environment: { profile: "non-local", deployment: current.deployment } as never,
        imageDigest: env.AWP_RUNTIME_IMAGE_DIGEST, network,
        policyValidation: { component: "worker", env: enabled },
      });
      expect(() => new DeploymentStartup({} as never, {
        ...composition.startup, policy: current.deployment, component: "worker",
        references: { assertCurrent: async () => ({ validUntil: publication.validUntil }) },
      })).not.toThrow();
      expect(() => new DeploymentStartup({} as never, {
        ...composition.startup, policy: current.deployment, component: "worker",
        requests: composition.startup.requests.map((request) => request.purpose === "mattermost" ? { ...request, method: "GET" } : request),
        references: { assertCurrent: async () => ({ validUntil: publication.validUntil }) },
      })).toThrow("DEPLOYMENT_STARTUP_INVALID");
      for (const override of [{ AWP_ENVIRONMENT: "PROD" }, { AWP_SUPERADMIN_ENVIRONMENT: "prod" }, { AWP_DEV_MATTERMOST_ENABLED: "false" }])
        expect(() => generateDevBootstrapDeployment({ ...enabled, ...override }, jira, mattermost)).toThrow();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
