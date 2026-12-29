import { describe, expect, it } from "vitest";

import { loadEnvironment } from "../../../packages/runtime-composition/src/config/environment.ts";
import {
  assertDeploymentAgreement,
  parseDeploymentPolicy,
} from "../../../packages/runtime-composition/src/pilot/deployment-config.ts";

const hash = `sha256:${"a".repeat(64)}` as const;
const ref = { id: "published-policy", version: 1, contentHash: hash };
export const policy = () => ({
  schemaVersion: 1,
  deploymentId: "pilot",
  version: 1,
  deploymentProfile: "pilot",
  runtimeProfile: "non-local",
  environmentScope: "NON_PROD",
  compositionKey: "qa-jira-gitlab-mattermost-test",
  workspaceId: "w1",
  projectIds: ["p1"],
  imageDigest: hash,
  inputPackageRef: ref,
  identityPolicyRef: ref,
  secretResolverPolicyRef: ref,
  signingPolicyRef: ref,
  telemetryPolicyRef: ref,
  networkPolicyRef: ref,
  artifactPolicyRef: ref,
  modelPolicyRef: ref,
  recoveryPolicyRef: ref,
  artifactMode: "GITLAB_ONLY",
  connectorBindings: ["jira", "gitlab", "mattermost"].map((provider) => ({ provider, ref })),
  endpoints: [
    {
      purpose: "identity",
      url: "https://identity.example.test/oidc",
      allowedOrigin: "https://identity.example.test",
    },
  ],
});

describe("008 deployment policy", () => {
  it("accepts explicit corporate policy and freezes nested values", () => {
    const parsed = parseDeploymentPolicy(policy());
    expect(parsed.deploymentProfile).toBe("pilot");
    expect(Object.isFrozen(parsed.projectIds)).toBe(true);
    expect(Object.isFrozen(parsed.connectorBindings[0]?.ref)).toBe(true);
  });
  it.each([
    { deploymentProfile: "production" },
    { runtimeProfile: "local" },
    { environmentScope: "PLATFORM_PROD" },
    { environmentScope: "PREPROD" },
    { compositionKey: "foundation" },
    { compositionKey: "qa-local" },
  ])("rejects closed-matrix conflicts %j", (patch) => {
    expect(() => parseDeploymentPolicy({ ...policy(), ...patch })).toThrow(
      "CONFIG_PROFILE_CONFLICT",
    );
  });
  it("requires exact references, complete connectors and no unknown secret fields", () => {
    expect(() => parseDeploymentPolicy({ ...policy(), inputPackageRef: undefined })).toThrow(
      "BLOCKED_INPUT",
    );
    expect(() => parseDeploymentPolicy({ ...policy(), connectorBindings: [] })).toThrow(
      "REQUIRED_CONNECTOR_MISSING",
    );
    expect(() => parseDeploymentPolicy({ ...policy(), password: "canary-private-value" })).toThrow(
      "CONFIG_UNKNOWN_FIELD",
    );
    expect(() =>
      parseDeploymentPolicy({ ...policy(), signingPolicyRef: { ...ref, id: "local-ed25519" } }),
    ).toThrow("LOCAL_COMPONENT_FORBIDDEN");
    expect(() =>
      parseDeploymentPolicy({ ...policy(), inputPackageRef: { ...ref, contentHash: "PASS" } }),
    ).toThrow("BLOCKED_INPUT");
  });
  it("permits absent providers only for the explicitly selected dev API", () => {
    const incomplete = { ...policy(), connectorBindings: [] };
    const bothFlags = {
      AWP_QA_WITHOUT_PROVIDERS_DEV: "true",
      AWP_SUPERADMIN_ENVIRONMENT: "dev",
    };
    for (const options of [
      {},
      { component: "api" as const, env: {} },
      { component: "api" as const, env: { AWP_QA_WITHOUT_PROVIDERS_DEV: "true" } },
      { component: "api" as const, env: { AWP_SUPERADMIN_ENVIRONMENT: "dev" } },
      { component: "api" as const, env: { ...bothFlags, AWP_SUPERADMIN_ENVIRONMENT: "prod" } },
      { component: "worker" as const, env: bothFlags },
    ]) {
      expect(() => parseDeploymentPolicy(incomplete, options)).toThrow(
        "REQUIRED_CONNECTOR_MISSING",
      );
    }
    const options = { component: "api" as const, env: bothFlags };
    expect(parseDeploymentPolicy(incomplete, options).connectorBindings).toEqual([]);
    expect(() =>
      parseDeploymentPolicy({ ...incomplete, environmentScope: "PLATFORM_PROD" }, options),
    ).toThrow("CONFIG_PROFILE_CONFLICT");
    expect(() =>
      parseDeploymentPolicy(
        {
          ...incomplete,
          connectorBindings: [{ provider: "jira", ref: { ...ref, contentHash: "bad" } }],
        },
        options,
      ),
    ).toThrow("BLOCKED_INPUT");
    expect(() =>
      parseDeploymentPolicy(
        {
          ...incomplete,
          connectorBindings: [
            { provider: "jira", ref },
            { provider: "jira", ref },
          ],
        },
        options,
      ),
    ).toThrow("REQUIRED_CONNECTOR_MISSING");
  });
  it("permits Jira and Mattermost only for the explicitly enabled demo worker", () => {
    const demo = {
      ...policy(),
      workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c",
      projectIds: ["014a1180-bd9d-4904-9b77-91e917967aaa"],
      connectorBindings: ["jira", "mattermost"].map((provider) => ({ provider, ref })),
    };
    const env = {
      AWP_ENVIRONMENT: "NON_PROD",
      AWP_SUPERADMIN_ENVIRONMENT: "dev",
      AWP_DEV_MATTERMOST_ENABLED: "true",
    };
    const options = { component: "worker" as const, env };
    expect(parseDeploymentPolicy(demo, options).connectorBindings).toHaveLength(2);
    expect(
      parseDeploymentPolicy({ ...demo, connectorBindings: [demo.connectorBindings[0]] }, options)
        .connectorBindings,
    ).toHaveLength(1);
    for (const override of [
      { AWP_ENVIRONMENT: undefined },
      { AWP_SUPERADMIN_ENVIRONMENT: undefined },
      { AWP_DEV_MATTERMOST_ENABLED: undefined },
    ])
      expect(() =>
        parseDeploymentPolicy(demo, { ...options, env: { ...env, ...override } }),
      ).toThrow("REQUIRED_CONNECTOR_MISSING");
    expect(() => parseDeploymentPolicy({ ...demo, projectIds: ["other"] }, options)).toThrow(
      "REQUIRED_CONNECTOR_MISSING",
    );
    expect(() => parseDeploymentPolicy({ ...demo, workspaceId: "other" }, options)).toThrow(
      "REQUIRED_CONNECTOR_MISSING",
    );
    expect(() =>
      parseDeploymentPolicy({ ...demo, connectorBindings: [demo.connectorBindings[1]] }, options),
    ).toThrow("REQUIRED_CONNECTOR_MISSING");
  });
  it("permits only the exact isolated create binding alongside QA in the enabled dev workspace", () => {
    const env = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev",
      AWP_DEV_MATTERMOST_ENABLED: "true", AWP_DEV_MM_JIRA_CREATE_ENABLED: "true" };
    const options = { component: "worker" as const, env };
    const jira = { provider: "jira", ref: { ...ref, id: "qa-jira-binding" } };
    const create = { provider: "jira", ref: { ...ref, id: "mm-jira-create-binding" } };
    const mm = { provider: "mattermost", ref: { ...ref, id: "qa-mattermost-binding" } };
    const demo = { ...policy(), workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c",
      projectIds: ["014a1180-bd9d-4904-9b77-91e917967aaa"], connectorBindings: [jira, create, mm] };
    expect(parseDeploymentPolicy(demo, options).connectorBindings).toHaveLength(3);
    expect(parseDeploymentPolicy({ ...demo, connectorBindings: [create, jira, mm] }, options).connectorBindings).toHaveLength(3);
    for (const denied of [
      { ...options, env: { ...env, AWP_DEV_MM_JIRA_CREATE_ENABLED: "false" } },
      { ...options, env: { ...env, AWP_SUPERADMIN_ENVIRONMENT: "prod" } },
    ]) expect(() => parseDeploymentPolicy(demo, denied)).toThrow();
    for (const connectorBindings of [
      [jira, jira, mm], [jira, create, create, mm], [jira, { ...create, ref: { ...create.ref, id: "other" } }, mm],
      [jira, { ...create, ref: { ...create.ref, version: 2 } }, mm],
      [{ ...jira, ref: { ...jira.ref, version: 2 } }, create, mm], [jira, create],
      [jira, create, { ...mm, ref: { ...mm.ref, id: "other" } }],
      [jira, create, { ...mm, ref: { ...mm.ref, version: 2 } }],
    ]) expect(() => parseDeploymentPolicy({ ...demo, connectorBindings }, options)).toThrow();
    expect(() => parseDeploymentPolicy({ ...demo, projectIds: ["other"] }, options)).toThrow();
  });
  it("allows only the specified dev browser host with both flags", () => {
    const bothFlags = { AWP_QA_WITHOUT_PROVIDERS_DEV: "true", AWP_SUPERADMIN_ENVIRONMENT: "dev" };
    const options = { component: "api" as const, env: bothFlags };
    const endpoint = {
      purpose: "browser",
      url: "https://workflow-platform.dev.sberdevices.ru",
      allowedOrigin: "https://workflow-platform.dev.sberdevices.ru",
    };
    expect(() =>
      parseDeploymentPolicy({ ...policy(), endpoints: [endpoint] }, options),
    ).not.toThrow();
    expect(() => parseDeploymentPolicy({ ...policy(), endpoints: [endpoint] })).toThrow(
      "ENDPOINT_POLICY_DENIED",
    );
    expect(() =>
      parseDeploymentPolicy(
        { ...policy(), endpoints: [{ ...endpoint, purpose: "identity" }] },
        options,
      ),
    ).toThrow("ENDPOINT_POLICY_DENIED");
    expect(() =>
      parseDeploymentPolicy(
        {
          ...policy(),
          endpoints: [
            {
              ...endpoint,
              url: "https://other.dev.sberdevices.ru",
              allowedOrigin: "https://other.dev.sberdevices.ru",
            },
          ],
        },
        options,
      ),
    ).toThrow("ENDPOINT_POLICY_DENIED");
  });
  it("allows the exact dev Vault endpoint only under both dev flags", () => {
    const endpoint = {
      purpose: "vault",
      url: "https://vault.dev.sberdevices.ru",
      allowedOrigin: "https://vault.dev.sberdevices.ru",
    };
    const both = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" };
    expect(() =>
      parseDeploymentPolicy({ ...policy(), endpoints: [endpoint] }, { env: both }),
    ).not.toThrow();
    for (const env of [{}, { AWP_ENVIRONMENT: "NON_PROD" }, { AWP_SUPERADMIN_ENVIRONMENT: "dev" }])
      expect(() => parseDeploymentPolicy({ ...policy(), endpoints: [endpoint] }, { env })).toThrow(
        "ENDPOINT_POLICY_DENIED",
      );
    expect(() =>
      parseDeploymentPolicy(
        { ...policy(), endpoints: [{ ...endpoint, purpose: "identity" }] },
        { env: both },
      ),
    ).toThrow("ENDPOINT_POLICY_DENIED");
  });
  it.each([
    "http://identity.example.test/oidc",
    "https://user:password@identity.example.test/oidc",
    "https://identity.example.test/oidc#token",
    "https://evil.test/oidc",
    "https://169.254.169.254/latest",
    "https://localhost/oidc",
  ])("rejects unsafe endpoint %s", (url) => {
    expect(() =>
      parseDeploymentPolicy({ ...policy(), endpoints: [{ ...policy().endpoints[0], url }] }),
    ).toThrow("ENDPOINT_POLICY_DENIED");
  });
  it("preserves local legacy mapping but cannot select non-local implicit credentials", () => {
    expect(loadEnvironment({ AWP_RUNTIME_PROFILE: "test" }).environmentScope).toBe("LOCAL");
    expect(() =>
      loadEnvironment({
        AWP_ENVIRONMENT: "NON_PROD",
        AWP_IDENTITY_ISSUER: "https://identity.example.test",
      }),
    ).toThrow("BLOCKED_INPUT");
    expect(() =>
      loadEnvironment({
        AWP_ENVIRONMENT: "LOCAL",
        AWP_DEPLOYMENT_CONFIG: JSON.stringify(policy()),
      }),
    ).toThrow("CONFIG_PROFILE_CONFLICT");
  });
  it("rejects default infrastructure credentials even with an otherwise valid config", () => {
    expect(() =>
      loadEnvironment({
        AWP_ENVIRONMENT: "NON_PROD",
        AWP_COMPOSITION: "qa-jira-gitlab-mattermost-test",
        AWP_IDENTITY_ISSUER: "https://identity.example.test",
        AWP_DEPLOYMENT_CONFIG: JSON.stringify(policy()),
        AWP_DATABASE_URL: "postgresql://awp_local:local-only@localhost/awp",
      }),
    ).toThrow("LOCAL_COMPONENT_FORBIDDEN");
  });
  it("binds both processes to exact config and artifact digests", () => {
    const parsed = parseDeploymentPolicy(policy());
    expect(() => assertDeploymentAgreement(parsed, parsed)).not.toThrow();
    expect(() =>
      assertDeploymentAgreement(
        parsed,
        parseDeploymentPolicy({ ...policy(), imageDigest: `sha256:${"b".repeat(64)}` }),
      ),
    ).toThrow("DEPLOYMENT_DIGEST_MISMATCH");
  });
  it("validates actual environment endpoints against the deployment policy", () => {
    const source = {
      AWP_ENVIRONMENT: "NON_PROD",
      AWP_COMPOSITION: "qa-jira-gitlab-mattermost-test",
      AWP_DEPLOYMENT_CONFIG: JSON.stringify(policy()),
      AWP_DATABASE_URL: "postgresql://service@database.example.test/awp?sslmode=verify-full",
      AWP_IDENTITY_ISSUER: "https://identity.example.test/oidc",
      AWP_IDENTITY_AUDIENCE: "awp",
    };
    expect(loadEnvironment(source).deployment?.deploymentProfile).toBe("pilot");
    expect(loadEnvironment(source)).not.toHaveProperty("s3Endpoint");
    expect(() =>
      loadEnvironment({ ...source, AWP_IDENTITY_ISSUER: "http://169.254.169.254/" }),
    ).toThrow("ENDPOINT_POLICY_DENIED");
    expect(() =>
      loadEnvironment({
        ...source,
        AWP_DATABASE_URL: "postgresql://postgres:postgres@database.example.test/awp",
      }),
    ).toThrow("LOCAL_COMPONENT_FORBIDDEN");
  });
});
