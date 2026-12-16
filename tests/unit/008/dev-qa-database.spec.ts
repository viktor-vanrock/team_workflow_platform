import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { pilotContentHash } from "../../../packages/platform-core/src/index.ts";
import {
  loadDevQaDeployment,
  prepareDevQaDatabase,
} from "../../../packages/runtime-composition/src/pilot/dev-qa-database.ts";

const digest = `sha256:${"a".repeat(64)}`;
const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
const databaseUrl = "postgresql://service:secure-value@database.internal:5432/workspace";
const env = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_RUNTIME_PROFILE: "non-local",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_QA_WITHOUT_PROVIDERS_DEV: "true",
  AWP_DATABASE_URL: databaseUrl,
  AWP_WORKSPACE_DATABASE_URL: databaseUrl,
  AWP_WORKSPACE_DATABASE_TLS: "disable",
};

function row() {
  const ref = { id: "policy", version: 1, contentHash: digest };
  const deployment = {
    schemaVersion: 1,
    deploymentId: "9559a3e5-3b53-5a38-9b8b-50c256ca141b",
    version: 2,
    deploymentProfile: "integration",
    runtimeProfile: "non-local",
    environmentScope: "NON_PROD",
    compositionKey: "qa-jira-gitlab-mattermost-test",
    workspaceId,
    projectIds: [projectId],
    imageDigest: digest,
    artifactMode: "GITLAB_ONLY",
    inputPackageRef: ref,
    identityPolicyRef: ref,
    secretResolverPolicyRef: ref,
    signingPolicyRef: ref,
    telemetryPolicyRef: ref,
    networkPolicyRef: ref,
    artifactPolicyRef: ref,
    modelPolicyRef: ref,
    recoveryPolicyRef: ref,
    connectorBindings: [],
    endpoints: [{ purpose: "identity", url: "https://identity.example/oidc", allowedOrigin: "https://identity.example" }],
  };
  const semanticBody = {
    schemaVersion: 1,
    kind: "DEPLOYMENT",
    id: deployment.deploymentId,
    version: deployment.version,
    workspaceId,
    projectId,
    body: deployment,
  };
  const hash = pilotContentHash(semanticBody);
  return { record_id: deployment.deploymentId, current_version: 2, current_hash: hash, kind: "DEPLOYMENT", semantic_body: semanticBody, content_hash: hash };
}

describe("dev QA database boundary", () => {
  it("limits DB-backed worker mode to both dev flags and the DB source", async () => {
    const workerEnv = { ...env, AWP_QA_WITHOUT_PROVIDERS_DEV: undefined, AWP_DEV_WORKER_CONFIG_SOURCE: "DB" };
    const prepared = prepareDevQaDatabase(workerEnv, "worker");
    expect(prepared.source.options).toMatchObject({
      connectTimeoutMS: 30_000,
      extra: { statement_timeout: 30_000, query_timeout: 30_000 },
    });
    expect(prepareDevQaDatabase(env).source.options).not.toHaveProperty("connectTimeoutMS");
    expect(() => prepared.assertUnchanged(workerEnv)).not.toThrow();
    for (const patch of [
      { AWP_ENVIRONMENT: "PLATFORM_PROD" },
      { AWP_SUPERADMIN_ENVIRONMENT: "prod" },
      { AWP_DEV_WORKER_CONFIG_SOURCE: undefined },
    ]) {
      expect(() => prepareDevQaDatabase({ ...workerEnv, ...patch }, "worker")).toThrow("CORPORATE_QA_DATABASE_MODE_DENIED");
      expect(() => prepared.assertUnchanged({ ...workerEnv, ...patch })).toThrow("CORPORATE_QA_DATABASE_URL_MISMATCH");
    }
    const selected = row();
    selected.semantic_body.body.connectorBindings = [{ provider: "jira", ref: { id: "jira", version: 1, contentHash: digest } }] as never[];
    const hash = pilotContentHash(selected.semantic_body);
    const query = vi.fn().mockResolvedValue([{ ...selected, current_hash: hash, content_hash: hash }]);
    const scope = { workspaceId, projectId };
    expect(await loadDevQaDeployment({ query } as never, scope, digest, workerEnv, "worker")).toMatchObject({ imageDigest: digest });
    await expect(loadDevQaDeployment({ query } as never, scope, digest, { ...workerEnv, AWP_SUPERADMIN_ENVIRONMENT: "prod" }, "worker")).rejects.toThrow("CORPORATE_QA_DATABASE_MODE_DENIED");
    const tampered = { ...selected, current_hash: `sha256:${"b".repeat(64)}`, content_hash: hash };
    await expect(loadDevQaDeployment({ query: vi.fn().mockResolvedValue([tampered]) } as never, scope, digest, workerEnv, "worker")).rejects.toThrow("CORPORATE_QA_DEPLOYMENT_HASH_MISMATCH");
    await expect(loadDevQaDeployment({ query } as never, scope, "invalid", workerEnv, "worker")).rejects.toThrow("CORPORATE_QA_IMAGE_DIGEST_INVALID");
  });

  it.each([
    { AWP_SUPERADMIN_ENVIRONMENT: undefined },
    { AWP_SUPERADMIN_ENVIRONMENT: "prod" },
    { AWP_QA_WITHOUT_PROVIDERS_DEV: undefined },
    { AWP_QA_WITHOUT_PROVIDERS_DEV: "false" },
  ])("rejects mode without both flags: %j", (patch) => {
    expect(() => prepareDevQaDatabase({ ...env, ...patch })).toThrow("CORPORATE_QA_DATABASE_MODE_DENIED");
  });

  it.each([
    "postgresql://service:secure-value@other.internal:5432/workspace",
    "postgresql://service:secure-value@database.internal:5433/workspace",
    "postgresql://service:secure-value@database.internal:5432/other",
    "postgresql://other:secure-value@database.internal:5432/workspace",
    "postgresql://service:another-value@database.internal:5432/workspace",
  ])("rejects a different connection before initialization", (url) => {
    expect(() => prepareDevQaDatabase({ ...env, AWP_DATABASE_URL: url })).toThrow("CORPORATE_QA_DATABASE_URL_MISMATCH");
  });

  it("accepts the default port and detects later changes", () => {
    const prepared = prepareDevQaDatabase({ ...env, AWP_DATABASE_URL: databaseUrl.replace(":5432/", "/") });
    expect(prepared.source.isInitialized).toBe(false);
    expect(() => prepared.assertUnchanged({ ...env, AWP_DATABASE_URL: databaseUrl.replace(":5432/", "/") })).not.toThrow();
    expect(() => prepared.assertUnchanged({ ...env, AWP_WORKSPACE_DATABASE_TLS: "verify-full" })).toThrow("CORPORATE_QA_DATABASE_URL_MISMATCH");
    expect(() => prepared.assertUnchanged({ ...env, AWP_WORKSPACE_DATABASE_URL: `${databaseUrl}2` })).toThrow("CORPORATE_QA_DATABASE_URL_MISMATCH");
  });

  it("rejects a changed CA after the initial connection configuration", () => {
    const directory = mkdtempSync(join(tmpdir(), "dev-qa-ca-"));
    const path = join(directory, "ca.pem");
    try {
      writeFileSync(path, "original ca");
      const secure = { ...env, AWP_WORKSPACE_DATABASE_TLS: "verify-full", AWP_WORKSPACE_DATABASE_CA_PATH: path };
      const prepared = prepareDevQaDatabase(secure);
      expect(() => prepared.assertUnchanged(secure)).not.toThrow();
      writeFileSync(path, "changed ca");
      expect(() => prepared.assertUnchanged(secure)).toThrow("CORPORATE_QA_DATABASE_URL_MISMATCH");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects invalid URLs, conflicting sources and invalid TLS without disclosing credentials", () => {
    expect(() => prepareDevQaDatabase({ ...env, AWP_WORKSPACE_DATABASE_URL: "not-a-url" })).toThrow("ENDPOINT_POLICY_DENIED");
    expect(() => prepareDevQaDatabase({ ...env, AWP_WORKSPACE_DATABASE_URL_FILE: "/unused" })).toThrow("WORKSPACE_DATABASE_CONFIGURATION_CONFLICT");
    expect(() => prepareDevQaDatabase({ ...env, AWP_WORKSPACE_DATABASE_TLS: "unsafe" })).toThrow("WORKSPACE_DATABASE_TLS_INVALID");
    try {
      prepareDevQaDatabase({ ...env, AWP_DATABASE_URL: databaseUrl.replace("secure-value", "secret-canary") });
      throw new Error("expected mismatch");
    } catch (error) {
      expect(String(error)).not.toContain("secret-canary");
      expect(String(error)).toContain("CORPORATE_QA_DATABASE_URL_MISMATCH");
    }
  });

  it("reads one current scoped deployment and rejects absence, ambiguity and tampering", async () => {
    const selected = row();
    const query = vi.fn().mockResolvedValueOnce([selected]).mockResolvedValueOnce([]).mockResolvedValueOnce([selected, selected]).mockResolvedValueOnce([{ ...selected, current_hash: digest }]);
    const source = { query } as never;
    const scope = { workspaceId, projectId };
    expect(await loadDevQaDeployment(source, scope, digest, env)).toMatchObject({ version: 2, imageDigest: digest });
    expect(query).toHaveBeenCalledWith(expect.stringContaining("h.current_version"), [workspaceId, projectId, digest]);
    await expect(loadDevQaDeployment(source, scope, digest, env)).rejects.toThrow("CORPORATE_QA_DEPLOYMENT_NOT_FOUND");
    await expect(loadDevQaDeployment(source, scope, digest, env)).rejects.toThrow("CORPORATE_QA_DEPLOYMENT_AMBIGUOUS");
    await expect(loadDevQaDeployment(source, scope, digest, env)).rejects.toThrow("CORPORATE_QA_DEPLOYMENT_HASH_MISMATCH");
    await expect(loadDevQaDeployment(source, scope, "invalid", env)).rejects.toThrow("CORPORATE_QA_IMAGE_DIGEST_INVALID");
    await expect(loadDevQaDeployment(source, scope, digest, { ...env, AWP_SUPERADMIN_ENVIRONMENT: "prod" })).rejects.toThrow("CORPORATE_QA_DATABASE_MODE_DENIED");
  });

  it("rejects inconsistent scoped records and a different selected digest", async () => {
    const selected = row();
    const wrongScope = { ...selected.semantic_body, workspaceId: "other" };
    const wrongDigest = { ...selected.semantic_body, body: { ...selected.semantic_body.body, imageDigest: `sha256:${"b".repeat(64)}` } };
    const rows = [wrongScope, wrongDigest].map((semantic_body) => ({
      ...selected,
      semantic_body,
      current_hash: pilotContentHash(semantic_body),
      content_hash: pilotContentHash(semantic_body),
    }));
    const query = vi.fn().mockResolvedValueOnce([rows[0]]).mockResolvedValueOnce([rows[1]]);
    const scope = { workspaceId, projectId };
    await expect(loadDevQaDeployment({ query } as never, scope, digest, env)).rejects.toThrow("CORPORATE_QA_DEPLOYMENT_HASH_MISMATCH");
    await expect(loadDevQaDeployment({ query } as never, scope, digest, env)).rejects.toThrow("CORPORATE_QA_DEPLOYMENT_SCOPE_MISMATCH");
  });
});
