import { describe, expect, it, vi } from "vitest";

import { createDevGitLabClient } from "../../../apps/api/src/extensions/dev-gitlab-client.ts";
import { gitLabOperationIdentityRouting } from "../../../packages/connector-gitlab/src/auth/gitlab-auth.ts";
import { CorporateConnectorFactories } from "../../../packages/runtime-composition/src/pilot/connector-factories.ts";
import { secretAllowedUseHash } from "../../../packages/runtime-composition/src/security/vault-secret-resolver.ts";

const scope = { workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c", projectId: "014a1180-bd9d-4904-9b77-91e917967aaa" };
const env = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev", AWP_DEV_GITLAB_ENABLED: "true" };
const ref = (id: string) => ({ id, version: 1, contentHash: `sha256:${"a".repeat(64)}` as const });
const binding = { ...scope, servicePrincipalId: "service", provider: "GITLAB" as const,
  ref: ref("0f8d6676-95bd-4fc2-bda8-bf6d9f149304"), profileRef: ref("profile"), connectionRef: ref("connection"), policyRef: ref("policy"),
  mode: "CORPORATE" as const, endpoint: "https://git.sberdevices.ru", expiresAt: "2099-01-01T00:00:00.000Z", gitlab: { numericProjectId: 141564 },
  routes: [{ method: "GET" as const, path: "/api/v4/projects/141564/merge_requests", match: "EXACT" as const, purpose: "CONNECTOR_READ" as const }] };
const mapping = { ref: ref("mapping"), secretRef: "secretref://dev/gitlab-read", mount: "rndml", path: "team-workflow-platform/workspace", field: "GITLAB_TOKEN", maximumLeaseMs: 1000,
  use: { ...scope, servicePrincipalId: "service", purpose: "CONNECTOR_READ" as const, profileRef: binding.profileRef, connectionRef: binding.connectionRef, policyRef: binding.policyRef } };

function fixture() {
  const authority = { authorize: vi.fn(async () => true) };
  const secretAuthorization = { authorize: vi.fn(async () => true), isCurrent: vi.fn(() => true) };
  const vault = { request: vi.fn(async () => ({ value: { data: { metadata: { version: 1, destroyed: false, deletion_time: "" }, data: { GITLAB_TOKEN: "private-test-token", OTHER: "other-private-test-token" } } }, credentialExpiresAt: Date.now() + 5000 })), usesNetwork: () => true };
  const network = { policy: { mode: "CORPORATE", deadlineMs: 5000 }, fetch: vi.fn<typeof fetch>(async () => Response.json([])) };
  const entries = [{ binding, credentials: [{ authentication: "GITLAB_PRIVATE_TOKEN" as const, mapping }] }];
  return { authority, secretAuthorization, vault, network, bindings: entries };
}

describe("dev GitLab Vault read client", () => {
  it("uses the scoped resolver and returns no token or other field", async () => {
    const connectors = fixture();
    const search = createDevGitLabClient(env, scope, connectors as never);
    expect(await search("RNDB2C-100", AbortSignal.timeout(5000))).toEqual({ matches: [], incomplete: false });
    expect(connectors.vault.request).toHaveBeenCalledOnce();
    expect(connectors.network.fetch).toHaveBeenCalledOnce();
    expect(new Headers(connectors.network.fetch.mock.calls[0]?.[1]?.headers).get("private-token")).toBe("private-test-token");
    expect(connectors.authority.authorize).toHaveBeenCalled();
    expect(connectors.secretAuthorization.authorize).toHaveBeenCalled();
  });

  it("denies missing flags, foreign scopes, identity or secret permission before network", async () => {
    for (const key of Object.keys(env)) {
      const connectors = fixture();
      expect(() => createDevGitLabClient({ ...env, [key]: undefined }, scope, connectors as never)).toThrow();
      expect(connectors.vault.request).not.toHaveBeenCalled();
    }
    for (const modifiedScope of [{ ...scope, workspaceId: "other" }, { ...scope, projectId: "other" }]) {
      const connectors = fixture();
      expect(() => createDevGitLabClient(env, modifiedScope, connectors as never)).toThrow();
      expect(connectors.network.fetch).not.toHaveBeenCalled();
    }
    for (const denied of ["identity", "secret"]) {
      const connectors = fixture();
      if (denied === "identity") connectors.authority.authorize.mockResolvedValue(false);
      else connectors.secretAuthorization.authorize.mockResolvedValue(false);
      await expect(createDevGitLabClient(env, scope, connectors as never)("RNDB2C-100", AbortSignal.timeout(5000))).rejects.toThrow();
      expect(connectors.vault.request).not.toHaveBeenCalled();
      expect(connectors.network.fetch).not.toHaveBeenCalled();
    }
  });

  it("does not make the standard GitLab factory accept the read-only profile", () => {
    const connectors = fixture();
    const standard = new CorporateConnectorFactories(connectors as never, { component: "api", env });
    const base = { ownerRef: "owner", rotationPolicyRef: "rotation", revocationRunbookRef: "revocation" };
    const config = { schemaVersion: "gitlab-connection-configuration@1.0.0" as const,
      identityReferences: {
        read: { ...base, reference: mapping.secretRef, referenceFingerprint: secretAllowedUseHash(mapping) as `sha256:${string}`,
          identityKind: "NON_HUMAN_PROJECT" as const, scope: "read_api" as const, nonHumanIdentityEvidenceRef: "read-proof" },
        trigger: { ...base, reference: "secretref://test/trigger", referenceFingerprint: `sha256:${"b".repeat(64)}` as `sha256:${string}`,
          identityKind: "NON_HUMAN_PROJECT" as const, scope: "pipeline_trigger" as const, nonHumanIdentityEvidenceRef: "trigger-proof" },
        webhook: { ...base, reference: "secretref://test/webhook", referenceFingerprint: `sha256:${"c".repeat(64)}` as `sha256:${string}`,
          identityMaterialKind: "STANDARD_WEBHOOK_HMAC_KEY" as const, keyVersionRef: "key" },
      }, operationIdentityRouting: gitLabOperationIdentityRouting, identitySeparationEvidenceHash: ref("separation").contentHash };
    expect(() => standard.gitlab(binding.ref.id, config, 141564)).toThrow("CORPORATE_CONNECTOR_DENIED");
    expect(connectors.vault.request).not.toHaveBeenCalled();
    expect(connectors.network.fetch).not.toHaveBeenCalled();
  });
});
