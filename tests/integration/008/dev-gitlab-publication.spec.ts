import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { assertDevJiraBinding } from "../../../apps/api/src/dev-jira-binding.ts";
import { finalizeWorkspaceIdentityPolicy } from "../../../packages/runtime-composition/src/bootstrap/workspace-identity-policy.ts";
import { loadWorkspaceInstallationConfig } from "../../../packages/runtime-composition/src/bootstrap/workspace-installation.ts";
import { TypeOrmCorporateConnectorAuthority } from "../../../packages/runtime-composition/src/pilot/connector-authority.ts";
import { loadDevQaJiraRefs } from "../../../packages/runtime-composition/src/pilot/dev-qa-jira-refs.ts";
import { PublishedDeploymentReferences } from "../../../packages/runtime-composition/src/pilot/published-deployment-references.ts";
import { parseCorporateVaultConfig } from "../../../packages/runtime-composition/src/security/corporate-vault-config.ts";
import { PublishedVaultSecretAuthorization } from "../../../packages/runtime-composition/src/security/published-vault-authorization.ts";
import { generateDevCorporateVaultConfig } from "../../../tools/deploy/dev-corporate-vault-config.mts";
import { publishDevGitLabConfiguration } from "../../../tools/deploy/dev-gitlab-publication.mts";
import { publishDevJiraProjectBinding } from "../../../tools/deploy/dev-jira-binding.mts";
import { publishDevJiraNetworkPolicy } from "../../../tools/deploy/dev-jira-network-bootstrap.mts";
import { publishDevJiraConfiguration } from "../../../tools/deploy/dev-jira-publication.mts";
import { publishGeneratedDevRuntime } from "../../../tools/deploy/dev-runtime-bootstrap.mts";
import { startUs3DatabaseFixture, stopUs3DatabaseFixture } from "../../support/002-us3-database.ts";
import { seedDevPilotFixture } from "../../support/008-dev-pilot-fixture.ts";
import { POSTGRES_TEST_IMAGES } from "../../testcontainers.config.ts";

vi.mock(
  "../../../packages/runtime-composition/src/pilot/dev-pilot-proof.ts",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("../../../packages/runtime-composition/src/pilot/dev-pilot-proof.ts")
    >()),
    devPilotPrincipalId: "30000000-0000-4000-8000-000000000003",
  }),
);

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")("dev GitLab publication", () => {
  it.each(POSTGRES_TEST_IMAGES)(
    "publishes exact immutable read-only configuration on %s",
    async (image) => {
      const fixture = await startUs3DatabaseFixture({ postgresImage: image });
      const directory = mkdtempSync(join(tmpdir(), "awp-gitlab-publication-"));
      try {
        const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
        const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
        await fixture.source.query(
          "INSERT INTO workspaces(id,key,name,state) VALUES($1,'bootstrap-qa','QA','ACTIVE')",
          [workspaceId],
        );
        await fixture.source.query(
          "INSERT INTO projects(id,workspace_id,key,name,state,classification_key) VALUES($1,$2,'bootstrap-qa','QA','ACTIVE','INTERNAL')",
          [projectId, workspaceId],
        );
        const path = join(directory, "workspace.json");
        const original = loadWorkspaceInstallationConfig({
          AWP_WORKSPACE_CONFIG_PATH: "infra/deploy/workspace.config.example.json",
        });
        writeFileSync(
          path,
          JSON.stringify(
            finalizeWorkspaceIdentityPolicy({
              ...original,
              tokens: {
                ...original.tokens,
                issuer: "https://sso.sberdevices.ru/realms/sberdevices",
              },
              session: {
                ...original.session,
                browserOrigin: "https://workflow-platform.dev.sberdevices.ru",
                callbackUrl: "https://workflow-platform.dev.sberdevices.ru/api/v1/auth/callback",
              },
              network: {
                ...original.network,
                validUntil: new Date(Date.now() + 3_600_000).toISOString(),
              },
            }),
          ),
        );
        const env = {
          AWP_ENVIRONMENT: "NON_PROD",
          AWP_SUPERADMIN_ENVIRONMENT: "dev",
          AWP_DEV_GITLAB_ENABLED: "true",
          AWP_QA_WITHOUT_PROVIDERS_DEV: "true",
          AWP_WORKSPACE_CONFIG_PATH: path,
          AWP_DEV_BOOTSTRAP_SSO_CIDRS: "192.0.2.1/32",
          AWP_DEV_BOOTSTRAP_VAULT_CIDRS: "172.18.0.143/32",
          AWP_RUNTIME_IMAGE_DIGEST: `sha256:${"a".repeat(64)}`,
        };
        await publishDevJiraNetworkPolicy(fixture.source, env);
        const first = await publishDevGitLabConfiguration(fixture.source, env, false);
        expect(await publishDevGitLabConfiguration(fixture.source, env, false)).toEqual(first);
        for (const flag of [
          "AWP_ENVIRONMENT",
          "AWP_SUPERADMIN_ENVIRONMENT",
          "AWP_DEV_GITLAB_ENABLED",
        ])
          await expect(
            publishDevGitLabConfiguration(fixture.source, { ...env, [flag]: undefined }, false),
          ).rejects.toThrow();
        const reports = (await fixture.source.query(
          "SELECT subject_kind,outcome,report FROM integration_validation_reports WHERE workspace_id=$1 AND subject_id=ANY($2::uuid[]) ORDER BY subject_kind",
          [workspaceId, [first.connection.id, first.profile.id, first.integrationBindingRef.id]],
        )) as { subject_kind: string; outcome: string; report: unknown }[];
        expect(reports.map((report) => report.subject_kind)).toEqual([
          "BINDING",
          "CONNECTION",
          "PROFILE",
        ]);
        expect(reports.every((report) => report.outcome === "VALID")).toBe(true);
        const rows = (await fixture.source.query(
          "SELECT content FROM connector_profile_revisions WHERE header_id=$1",
          [first.profile.id],
        )) as { content: { capabilityConfigurations: { operations: { effect: string }[] }[] } }[];
        expect(rows).toHaveLength(1);
        expect(
          rows[0]!.content.capabilityConfigurations[0]!.operations.every(
            (operation) => operation.effect === "READ",
          ),
        ).toBe(true);
        const jiraConfiguration = await publishDevJiraConfiguration(fixture.source, env);
        const jira = await publishDevJiraProjectBinding(fixture.source, env, jiraConfiguration);
        await seedDevPilotFixture(fixture.source, env, jira.integrationBindingRef);
        const deployment = await publishGeneratedDevRuntime(
          fixture.source,
          env,
          jira,
          undefined,
          first,
        );
        expect(
          await publishGeneratedDevRuntime(fixture.source, env, jira, undefined, first),
        ).toEqual(deployment);
        const approved = await new PublishedDeploymentReferences(fixture.source, deployment, 5000, {
          component: "api",
          env,
        }).load(deployment, new AbortController().signal);
        await expect(
          assertDevJiraBinding(fixture.source, deployment, approved.publications, env),
        ).resolves.toBeUndefined();
        await expect(loadDevQaJiraRefs(fixture.source, deployment, env)).resolves.toMatchObject({
          bindingRef: jira.integrationBindingRef,
        });
        const vault = await generateDevCorporateVaultConfig(fixture.source, deployment, env);
        expect(vault.connectors).toHaveLength(2);
        const parsed = parseCorporateVaultConfig(
          vault,
          { profile: "non-local", environmentScope: "NON_PROD", deployment } as never,
          approved.publications,
          { component: "api", env },
        );
        const connector = parsed.connectors.find(
          ({ grant }) => grant.binding.provider === "GITLAB",
        )!;
        const authority = new TypeOrmCorporateConnectorAuthority(
          fixture.source,
          parsed.connectors.map(({ grant }) => grant),
        );
        await expect(
          authority.authorize(
            connector.grant.binding,
            "CONNECTOR_READ",
            new AbortController().signal,
          ),
        ).resolves.toBe(true);
        const credential = connector.credentials[0]!;
        const authorization = new PublishedVaultSecretAuthorization(
          fixture.source,
          parsed.policyRef,
          [
            {
              mapping: credential.credential.mapping,
              approvedMappingHash: credential.approvedMappingHash,
            },
          ],
          async (_use, signal) =>
            authority.authorize(connector.grant.binding, "CONNECTOR_READ", signal),
          1000,
          { component: "api", env },
        );
        const mapping = credential.credential.mapping;
        await expect(
          authorization.authorize(mapping.use, mapping, new AbortController().signal),
        ).resolves.toBe(true);
        expect(authorization.isCurrent(mapping.use, mapping)).toBe(true);
        for (const component of ["api", "worker"] as const)
          expect(() =>
            parseCorporateVaultConfig(
              vault,
              { profile: "non-local", environmentScope: "NON_PROD", deployment } as never,
              approved.publications,
              { component, env },
            ),
          ).not.toThrow();
      } finally {
        rmSync(directory, { recursive: true, force: true });
        await stopUs3DatabaseFixture(fixture);
      }
    },
    120_000,
  );
});
