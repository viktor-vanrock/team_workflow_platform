import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Ajv } from "ajv/dist/ajv.js";
import { describe, expect, it } from "vitest";

import {
  pilotContentHash,
  validateInputPackage008,
} from "../../../packages/platform-core/src/index.ts";
import { PinnedNetworkTransport } from "../../../packages/runtime-composition/src/pilot/network-policy.ts";
import { generateDevBootstrapDeployment, readDevBootstrapImageDigest } from "../../../tools/deploy/dev-bootstrap-deployment.mts";
import {
  devBootstrapJiraEndpoint,
  devBootstrapVaultEndpoint,
  readDevBootstrapSsoCidrs,
  readDevBootstrapVaultCidrs,
} from "../../../tools/deploy/dev-bootstrap-network.mts";
import { generateDevBootstrapPolicies } from "../../../tools/deploy/dev-bootstrap-policies.mts";
import { readDevBootstrapWorkspace } from "../../../tools/deploy/dev-bootstrap-workspace.mts";
import { generateDevJiraAssigneeNetworkPolicy } from "../../../tools/deploy/dev-jira-assignee-network.mts";
import { generateDevNetworkDeadlinePolicy } from "../../../tools/deploy/dev-network-deadline-bootstrap.mts";
import { publishDevRuntimeBundle } from "../../../tools/deploy/dev-runtime-bootstrap.mts";

describe("dev runtime bootstrap template", () => {
  it("rejects assignment without the Mattermost create binding", () => {
    expect(() => generateDevBootstrapDeployment({ AWP_DEV_MM_JIRA_ASSIGN_ENABLED: "true" }))
      .toThrow("DEV_RUNTIME_BOOTSTRAP_ENVIRONMENT_DENIED");
  });
  it("passes agent, creation and assignment flags to the bootstrap job only when explicitly enabled", () => {
    const template = readFileSync(
      new URL("../../../tools/deploy/qa-api-dev-runtime-bootstrap.job.tpl", import.meta.url),
      "utf8",
    );
    for (const flag of ["AWP_DEV_HERMES_MM_AGENT_ENABLED", "AWP_DEV_MM_JIRA_CREATE_ENABLED", "AWP_DEV_MM_JIRA_ASSIGN_ENABLED"]) {
      expect(template).toContain(
        `{{- if eq (default "" .Values.configMap.config.${flag}) "true" }}\n            - name: ${flag}\n              value: "true"\n            {{- end }}`,
      );
      for (const component of ["qa-api", "worker", "hermes"]) {
        const values = readFileSync(new URL(`../../../envs/dev/${component}.yaml`, import.meta.url), "utf8");
        expect(values).not.toContain(flag);
      }
    }
  });
  it("restricts Jira provisioning routes to the create-only workflow", () => {
    const endpoint = devBootstrapJiraEndpoint();
    expect(endpoint.origin).toBe("https://tasks.sberdevices.ru");
    expect(endpoint.addressRanges).toEqual(["10.135.255.197/32"]);
    expect(endpoint.routes).toEqual([
      { path: "/", match: "EXACT", methods: ["GET"], queryKeys: [] },
      { path: "/rest/api/2/project/RNDB2C", match: "EXACT", methods: ["GET"], queryKeys: [] },
      {
        path: "/rest/api/2/mypermissions",
        match: "EXACT",
        methods: ["GET"],
        queryKeys: ["projectKey", "permissions"],
      },
      {
        path: "/rest/api/2/search",
        match: "EXACT",
        methods: ["GET"],
        queryKeys: ["jql", "fields", "maxResults", "startAt"],
      },
      {
        path: "/rest/api/2/issue/createmeta",
        match: "EXACT",
        methods: ["GET"],
        queryKeys: ["projectIds", "issuetypeIds", "expand"],
      },
      { path: "/rest/api/2/issue", match: "EXACT", methods: ["POST"], queryKeys: [] },
      {
        path: "/rest/api/2/issue/",
        match: "PREFIX",
        methods: ["GET"],
        queryKeys: ["fields", "expand"],
      },
    ]);
  });
  it("authorizes only the exact Jira root startup route in addition to the probe routes", async () => {
    const endpoint = devBootstrapJiraEndpoint();
    const network = new PinnedNetworkTransport(
      {
        ref: { id: "qa-jira-network", version: 1, contentHash: `sha256:${"a".repeat(64)}` },
        mode: "CORPORATE",
        validUntil: new Date(Date.now() + 600_000).toISOString(),
        deadlineMs: 5000,
        maximumRequestBytes: 65536,
        maximumResponseBytes: 65536,
        endpoints: [endpoint],
      },
      { resolve: async () => ["10.135.255.197"] },
    );
    expect(await network.authorizeEndpoint(endpoint.origin, "GET")).toBe(true);
    expect(await network.authorizeEndpoint(endpoint.origin, "POST")).toBe(false);
    expect(await network.authorizeEndpoint(`${endpoint.origin}/other`, "GET")).toBe(false);
  });
  it("requires explicitly configured and valid Vault CIDRs", () => {
    expect(() => readDevBootstrapVaultCidrs({})).toThrow(
      "DEV_RUNTIME_BOOTSTRAP_VAULT_CIDRS_REQUIRED",
    );
    for (const value of ["invalid", "10.1.2.3/33", "10.1.2.3/32,10.1.2.3/32"])
      expect(() => readDevBootstrapVaultCidrs({ AWP_DEV_BOOTSTRAP_VAULT_CIDRS: value })).toThrow(
        "DEV_RUNTIME_BOOTSTRAP_VAULT_CIDRS_INVALID",
      );
    expect(readDevBootstrapVaultCidrs({ AWP_DEV_BOOTSTRAP_VAULT_CIDRS: "10.1.2.3/32" })).toEqual([
      "10.1.2.3/32",
    ]);
    expect(devBootstrapVaultEndpoint({ AWP_DEV_BOOTSTRAP_VAULT_CIDRS: "172.18.0.143/32" })).toEqual(
      {
        origin: "https://vault.dev.sberdevices.ru",
        addressRanges: ["172.18.0.143/32"],
        routes: [
          { path: "/v1/auth/advosd/login", match: "EXACT", methods: ["POST"], queryKeys: [] },
          {
            path: "/v1/rndml/data/team-workflow-platform/workspace",
            match: "EXACT",
            methods: ["GET"],
            queryKeys: ["version"],
          },
        ],
      },
    );
  });
  it("enforces the Vault address, routes and TLS through network policy", async () => {
    const endpoint = devBootstrapVaultEndpoint({
      AWP_DEV_BOOTSTRAP_VAULT_CIDRS: "172.18.0.143/32",
    });
    const policy = {
      ref: { id: "qa-jira-network", version: 1, contentHash: `sha256:${"a".repeat(64)}` },
      mode: "CORPORATE",
      validUntil: new Date(Date.now() + 600_000).toISOString(),
      deadlineMs: 5000,
      maximumRequestBytes: 65536,
      maximumResponseBytes: 65536,
      endpoints: [endpoint],
    } as const;
    const allowed = new PinnedNetworkTransport(policy, { resolve: async () => ["172.18.0.143"] });
    const denied = new PinnedNetworkTransport(policy, { resolve: async () => ["172.18.0.144"] });
    const login = `${endpoint.origin}/v1/auth/advosd/login`;
    expect(await allowed.authorizeEndpoint(login, "POST")).toBe(true);
    expect(await denied.authorizeEndpoint(login, "POST")).toBe(false);
    expect(await allowed.authorizeEndpoint(login, "GET")).toBe(false);
    expect(await allowed.authorizeEndpoint(`${endpoint.origin}/v1/other`, "GET")).toBe(false);
    expect(allowed.agentOptionsForOrigin(endpoint.origin).rejectUnauthorized).toBe(true);
    expect(allowed.agentOptionsForOrigin(endpoint.origin).checkServerIdentity).toBeTypeOf(
      "function",
    );
  });
  it("requires an explicit valid runtime image digest", () => {
    for (const value of [undefined, "", "  "])
      expect(() => readDevBootstrapImageDigest({ AWP_RUNTIME_IMAGE_DIGEST: value })).toThrow(
        "DEV_RUNTIME_BOOTSTRAP_IMAGE_DIGEST_REQUIRED",
      );
    for (const value of ["<no value>", "sha256:abc", `sha256:${"A".repeat(64)}`])
      expect(() => readDevBootstrapImageDigest({ AWP_RUNTIME_IMAGE_DIGEST: value })).toThrow(
        "DEV_RUNTIME_BOOTSTRAP_IMAGE_DIGEST_INVALID",
      );
    const digest = `sha256:${"a".repeat(64)}`;
    expect(readDevBootstrapImageDigest({ AWP_RUNTIME_IMAGE_DIGEST: digest })).toBe(digest);
  });
  it("generates eight deterministic, scoped policies only in the explicit QA dev mode", () => {
    const directory = mkdtempSync(join(tmpdir(), "awp-bootstrap-policies-"));
    const path = join(directory, "workspace.json");
    const validUntil = new Date(Date.now() + 600_000).toISOString();
    const workspace = {
      tokens: { mode: "CORPORATE", canary: "private-workspace-canary" },
      network: { mode: "CORPORATE", validUntil },
      session: {
        policyRef: { id: "identity-policy", version: 1, contentHash: `sha256:${"a".repeat(64)}` },
        browserOrigin: "https://workflow.example.org",
        callbackUrl: "https://workflow.example.org/api/v1/auth/callback",
        returnPaths: ["/access", "/admin/users", "/projects", "/projects/new"],
      },
    };
    const env = {
      AWP_ENVIRONMENT: "NON_PROD",
      AWP_SUPERADMIN_ENVIRONMENT: "dev",
      AWP_QA_WITHOUT_PROVIDERS_DEV: "true",
      AWP_WORKSPACE_CONFIG_PATH: path,
      AWP_DEV_BOOTSTRAP_SSO_CIDRS: "192.0.2.2/32,192.0.2.1/32",
    };
    try {
      writeFileSync(path, JSON.stringify(workspace));
      const policies = generateDevBootstrapPolicies(env);
      const jiraEnv = { ...env, AWP_DEV_BOOTSTRAP_VAULT_CIDRS: "172.18.0.143/32" };
      const jira = generateDevNetworkDeadlinePolicy(jiraEnv, false, false);
      const legacyEndpoint = jira.previous.document.endpoints.find((endpoint) => endpoint.origin === "https://tasks.sberdevices.ru");
      expect(legacyEndpoint).toEqual({ ...devBootstrapJiraEndpoint(), routes: devBootstrapJiraEndpoint().routes.filter((route) => route.path !== "/rest/api/2/issue/createmeta") });
      const createPolicy = generateDevNetworkDeadlinePolicy({ ...jiraEnv, AWP_DEV_MM_JIRA_CREATE_ENABLED: "true" }, false, false);
      expect(createPolicy.previous.document.endpoints.find((endpoint) => endpoint.origin === "https://tasks.sberdevices.ru")).toEqual(legacyEndpoint);
      const assigneeEnv = { ...jiraEnv, AWP_DEV_MM_JIRA_CREATE_ENABLED: "true", AWP_DEV_MATTERMOST_ENABLED: "true" };
      const assigneePolicy = generateDevJiraAssigneeNetworkPolicy(assigneeEnv, true, false);
      const oldJira = assigneePolicy.previous.document.endpoints.find((endpoint) => endpoint.origin === "https://tasks.sberdevices.ru")!;
      const newJira = assigneePolicy.document.endpoints.find((endpoint) => endpoint.origin === "https://tasks.sberdevices.ru")!;
      expect(newJira.routes).toEqual([...oldJira.routes, { path: "/rest/api/2/user", match: "EXACT", methods: ["GET"], queryKeys: ["username"] }]);
      expect(assigneePolicy.ref.version).toBe(1);
      expect(assigneePolicy.ref.id).not.toBe(assigneePolicy.previous.ref.id);
      expect(assigneePolicy.previous).toEqual(generateDevNetworkDeadlinePolicy(assigneeEnv, true, false));
      expect(() => new PinnedNetworkTransport({ ...assigneePolicy.document, ref: assigneePolicy.ref } as never)).not.toThrow();
      expect(() => generateDevJiraAssigneeNetworkPolicy({ ...assigneeEnv, AWP_DEV_MM_JIRA_CREATE_ENABLED: "false" }, true, false)).toThrow("DEV_JIRA_ASSIGNEE_NETWORK_SCOPE_DENIED");
      expect(jira.previous.document).toMatchObject({ deadlineMs: 5000 });
      expect(jira.document).toEqual({ ...jira.previous.document, deadlineMs: 25_000 });
      expect(
        () => new PinnedNetworkTransport({ ...jira.document, ref: jira.ref } as never),
      ).not.toThrow();
      expect(() =>
        generateDevNetworkDeadlinePolicy({ ...jiraEnv, AWP_ENVIRONMENT: undefined }, false, false),
      ).toThrow("DEV_RUNTIME_BOOTSTRAP_ENVIRONMENT_DENIED");
      expect(() =>
        generateDevNetworkDeadlinePolicy(
          { ...jiraEnv, AWP_SUPERADMIN_ENVIRONMENT: undefined },
          false,
          false,
        ),
      ).toThrow("DEV_RUNTIME_BOOTSTRAP_ENVIRONMENT_DENIED");
      expect(policies.map((policy) => policy.kind)).toEqual([
        "INPUT_PACKAGE",
        "SECRET_RESOLVER_POLICY",
        "SIGNING_POLICY",
        "TELEMETRY_POLICY",
        "NETWORK_POLICY",
        "ARTIFACT_POLICY",
        "MODEL_POLICY",
        "RECOVERY_POLICY",
      ]);
      expect(generateDevBootstrapPolicies(env)).toEqual(policies);
      const previousDocuments = [
        {
          schemaVersion: 1,
          id: "qa-input-package",
          version: 1,
          profile: "integration",
          scope: {
            workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c",
            projectIds: ["014a1180-bd9d-4904-9b77-91e917967aaa"],
          },
          status: "NOT_REVIEWED_DEV",
        },
        { status: "NOT_CONFIGURED" },
        { status: "NOT_CONFIGURED" },
        { mode: "CORPORATE", export: "DISABLED_DEV" },
        {
          mode: "CORPORATE",
          validUntil,
          deadlineMs: 5000,
          maximumRequestBytes: 65536,
          maximumResponseBytes: 65536,
          endpoints: [
            {
              origin: "https://sso.sberdevices.ru",
              addressRanges: ["192.0.2.1/32", "192.0.2.2/32"],
              routes: [
                { path: "/realms/sberdevices", match: "EXACT", methods: ["GET"], queryKeys: [] },
              ],
            },
          ],
        },
        { status: "NOT_CONFIGURED" },
        { status: "NOT_CONFIGURED" },
        { status: "NOT_CONFIGURED" },
      ];
      expect(policies.map((policy) => policy.document)).toEqual(previousDocuments);
      expect(policies.map((policy) => policy.ref.contentHash)).toEqual(
        previousDocuments.map(pilotContentHash),
      );
      expect(new Set(policies.map((policy) => policy.ref.id)).size).toBe(8);
      for (const policy of policies) {
        expect(policy.ref.version).toBe(1);
        expect(policy.ref.contentHash).toBe(pilotContentHash(policy.document));
        expect(policy.validUntil).toBe(validUntil);
      }
      expect(JSON.stringify(policies)).not.toContain("private-workspace-canary");
      expect(policies[0]?.document).toMatchObject({
        status: "NOT_REVIEWED_DEV",
        scope: {
          workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c",
          projectIds: ["014a1180-bd9d-4904-9b77-91e917967aaa"],
        },
      });
      expect(validateInputPackage008(policies[0]!.document, "N2").status).not.toBe("PASS");
      expect(policies.find((policy) => policy.kind === "TELEMETRY_POLICY")?.document).toEqual({
        mode: "CORPORATE",
        export: "DISABLED_DEV",
      });
      expect(policies.find((policy) => policy.kind === "SIGNING_POLICY")?.document).toEqual({
        status: "NOT_CONFIGURED",
      });
      const network = policies.find((policy) => policy.kind === "NETWORK_POLICY")!;
      expect(network.document.endpoints).toEqual([
        {
          origin: "https://sso.sberdevices.ru",
          addressRanges: ["192.0.2.1/32", "192.0.2.2/32"],
          routes: [
            { path: "/realms/sberdevices", match: "EXACT", methods: ["GET"], queryKeys: [] },
          ],
        },
      ]);
      expect(
        () => new PinnedNetworkTransport({ ...network.document, ref: network.ref } as never),
      ).not.toThrow();
      for (const patch of [
        { AWP_ENVIRONMENT: "PLATFORM_PROD" },
        { AWP_SUPERADMIN_ENVIRONMENT: "prod" },
        { AWP_QA_WITHOUT_PROVIDERS_DEV: "false" },
      ])
        expect(() => generateDevBootstrapPolicies({ ...env, ...patch })).toThrow(
          "DEV_RUNTIME_BOOTSTRAP_ENVIRONMENT_DENIED",
        );
      expect(() =>
        generateDevBootstrapPolicies({ ...env, AWP_DEV_BOOTSTRAP_SSO_CIDRS: "" }),
      ).toThrow("DEV_RUNTIME_BOOTSTRAP_SSO_CIDRS_REQUIRED");
      for (const delta of [-1000, 0, 299_000]) {
        writeFileSync(
          path,
          JSON.stringify({
            ...workspace,
            network: {
              ...workspace.network,
              validUntil: new Date(Date.now() + delta).toISOString(),
            },
          }),
        );
        expect(() => generateDevBootstrapPolicies(env)).toThrow(
          "DEV_RUNTIME_BOOTSTRAP_NETWORK_EXPIRY_TOO_SOON",
        );
      }
      writeFileSync(
        path,
        JSON.stringify({ ...workspace, network: { ...workspace.network, validUntil: "invalid" } }),
      );
      expect(() => generateDevBootstrapPolicies(env)).toThrow(
        "DEV_RUNTIME_BOOTSTRAP_NETWORK_EXPIRY_INVALID",
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it("reads the exact identity policy ref from the workspace configuration", () => {
    const directory = mkdtempSync(join(tmpdir(), "awp-bootstrap-workspace-"));
    const path = join(directory, "workspace.json");
    const ref = { id: "workspace-policy", version: 2, contentHash: `sha256:${"a".repeat(64)}` };
    const config = {
      tokens: { mode: "CORPORATE" },
      network: { mode: "CORPORATE" },
      session: {
        policyRef: ref,
        browserOrigin: "https://workflow.example.org",
        callbackUrl: "https://workflow.example.org/api/v1/auth/callback",
        returnPaths: ["/access", "/admin/users", "/projects", "/projects/new"],
      },
    };
    try {
      writeFileSync(path, JSON.stringify(config));
      expect(
        readDevBootstrapWorkspace({ AWP_WORKSPACE_CONFIG_PATH: path }).session.policyRef,
      ).toEqual(ref);
      writeFileSync(
        path,
        JSON.stringify({ ...config, session: { ...config.session, policyRef: {} } }),
      );
      expect(() => readDevBootstrapWorkspace({ AWP_WORKSPACE_CONFIG_PATH: path })).toThrow(
        "DEV_RUNTIME_BOOTSTRAP_WORKSPACE_CONFIG_INVALID",
      );
      expect(() => readDevBootstrapWorkspace({})).toThrow(
        "DEV_RUNTIME_BOOTSTRAP_WORKSPACE_CONFIG_INVALID",
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it("requires explicit valid SSO CIDRs for the generated dev bootstrap", () => {
    expect(() => readDevBootstrapSsoCidrs({})).toThrow("DEV_RUNTIME_BOOTSTRAP_SSO_CIDRS_REQUIRED");
    expect(() => readDevBootstrapSsoCidrs({ AWP_DEV_BOOTSTRAP_SSO_CIDRS: "  " })).toThrow(
      "DEV_RUNTIME_BOOTSTRAP_SSO_CIDRS_REQUIRED",
    );
    for (const value of ["example.org/32", "192.0.2.1", "192.0.2.1/33", "192.0.2.1/32,"])
      expect(() => readDevBootstrapSsoCidrs({ AWP_DEV_BOOTSTRAP_SSO_CIDRS: value })).toThrow(
        "DEV_RUNTIME_BOOTSTRAP_SSO_CIDRS_INVALID",
      );
    expect(
      readDevBootstrapSsoCidrs({
        AWP_DEV_BOOTSTRAP_SSO_CIDRS: "192.0.2.1/32, 2001:db8::/32",
      }),
    ).toEqual(["192.0.2.1/32", "2001:db8::/32"]);
  });
  it("rejects execution outside dev and non-production before accessing the database", async () => {
    await expect(
      publishDevRuntimeBundle({} as never, {}, { AWP_ENVIRONMENT: "NON_PROD" }),
    ).rejects.toThrow("DEV_RUNTIME_BOOTSTRAP_ENVIRONMENT_DENIED");
    await expect(
      publishDevRuntimeBundle(
        {} as never,
        {},
        { AWP_ENVIRONMENT: "PLATFORM_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" },
      ),
    ).rejects.toThrow("DEV_RUNTIME_BOOTSTRAP_ENVIRONMENT_DENIED");
  });
  it("conforms to the versioned envelope schema while leaving deployment values as placeholders", () => {
    const schema = JSON.parse(
      readFileSync(
        new URL("../../../tools/deploy/dev-runtime-bootstrap.schema.json", import.meta.url),
        "utf8",
      ),
    ) as object;
    const template: unknown = JSON.parse(
      readFileSync(
        new URL(
          "../../../docs/deployment/worker-vault-values/runtime-bootstrap.example.json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    expect(new Ajv().validate(schema, template)).toBe(true);
    expect(JSON.stringify(template)).toContain("<DEPLOYMENT_POLICY>");
  });
});
