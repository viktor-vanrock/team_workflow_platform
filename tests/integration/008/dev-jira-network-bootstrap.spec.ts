import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { assertDevJiraBinding } from "../../../apps/api/src/dev-jira-binding.ts";
import { defaultClassificationCatalog, DenyByDefaultAuthorizationPolicy } from "../../../packages/platform-core/src/index.ts";
import { TypeOrmScopedAccessRepository } from "../../../packages/platform-persistence-typeorm/src/index.ts";
import { finalizeWorkspaceIdentityPolicy } from "../../../packages/runtime-composition/src/bootstrap/workspace-identity-policy.ts";
import { loadWorkspaceInstallationConfig } from "../../../packages/runtime-composition/src/bootstrap/workspace-installation.ts";
import { readDevMmCreateTarget } from "../../../packages/runtime-composition/src/jira/dev-mm-create-target.ts";
import { resolvePublishedQaProjectConfiguration } from "../../../packages/runtime-composition/src/jira/qa-local-project-configuration.ts";
import { devMattermostChannelId } from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { loadDevQaJiraRefs } from "../../../packages/runtime-composition/src/pilot/dev-qa-jira-refs.ts";
import { PublishedDeploymentReferences } from "../../../packages/runtime-composition/src/pilot/published-deployment-references.ts";
import { parseCorporateVaultConfig } from "../../../packages/runtime-composition/src/security/corporate-vault-config.ts";
import { generateDevCorporateVaultConfig } from "../../../tools/deploy/dev-corporate-vault-config.mts";
import { publishDevJiraProjectBinding } from "../../../tools/deploy/dev-jira-binding.mts";
import { publishDevJiraNetworkPolicy } from "../../../tools/deploy/dev-jira-network-bootstrap.mts";
import {
  devJiraPublicationReady,
  publishDevJiraConfiguration,
} from "../../../tools/deploy/dev-jira-publication.mts";
import { publishDevMattermostMembershipEvidence } from "../../../tools/deploy/dev-mattermost-evidence-publication.mts";
import { publishDevMattermostConfiguration } from "../../../tools/deploy/dev-mattermost-publication.mts";
import {
  generateDevNetworkDeadlinePolicy,
  publishDevNetworkDeadlinePolicy,
} from "../../../tools/deploy/dev-network-deadline-bootstrap.mts";
import { publishDevQaPolicies } from "../../../tools/deploy/dev-qa-policy-bootstrap.mts";
import { publishGeneratedDevRuntime } from "../../../tools/deploy/dev-runtime-bootstrap.mts";
import { startUs3DatabaseFixture, stopUs3DatabaseFixture } from "../../support/002-us3-database.ts";
import { seedDevPilotFixture } from "../../support/008-dev-pilot-fixture.ts";
import { POSTGRES_TEST_IMAGES } from "../../testcontainers.config.ts";

// Select an existing seeded HUMAN for the test demo set; production has a fixed member.
vi.mock(
  "../../../packages/runtime-composition/src/pilot/dev-pilot-proof.ts",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("../../../packages/runtime-composition/src/pilot/dev-pilot-proof.ts")
    >()),
    devPilotPrincipalId: "30000000-0000-4000-8000-000000000003",
  }),
);

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")(
  "dev Jira network publication",
  () => {
    it.each(POSTGRES_TEST_IMAGES)("upgrades an existing Mattermost deployment for task creation on %s", async (image) => {
      const fixture = await startUs3DatabaseFixture({ postgresImage: image });
      const directory = mkdtempSync(join(tmpdir(), "awp-mm-create-upgrade-"));
      const path = join(directory, "workspace.json");
      const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
      const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
      try {
        await fixture.source.query("INSERT INTO workspaces(id,key,name,state) VALUES($1,'bootstrap-qa','QA','ACTIVE')", [workspaceId]);
        await fixture.source.query("INSERT INTO projects(id,workspace_id,key,name,state,classification_key) VALUES($1,$2,'bootstrap-qa','QA','ACTIVE','INTERNAL')", [projectId, workspaceId]);
        const original = loadWorkspaceInstallationConfig({ AWP_WORKSPACE_CONFIG_PATH: "infra/deploy/workspace.config.example.json" });
        writeFileSync(path, JSON.stringify(finalizeWorkspaceIdentityPolicy({ ...original,
          tokens: { ...original.tokens, issuer: "https://sso.sberdevices.ru/realms/sberdevices" },
          session: { ...original.session, browserOrigin: "https://workflow-platform.dev.sberdevices.ru",
            callbackUrl: "https://workflow-platform.dev.sberdevices.ru/api/v1/auth/callback" },
          network: { ...original.network, validUntil: new Date(Date.now() + 3_600_000).toISOString() } })));
        const env = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev", AWP_QA_WITHOUT_PROVIDERS_DEV: "true",
          AWP_WORKSPACE_CONFIG_PATH: path, AWP_DEV_BOOTSTRAP_SSO_CIDRS: "192.0.2.1/32",
          AWP_DEV_BOOTSTRAP_VAULT_CIDRS: "172.18.0.143/32", AWP_RUNTIME_IMAGE_DIGEST: `sha256:${"a".repeat(64)}` };
        await publishDevJiraNetworkPolicy(fixture.source, env);
        const refs = await publishDevJiraConfiguration(fixture.source, env);
        const jira = await publishDevJiraProjectBinding(fixture.source, env, refs);
        await seedDevPilotFixture(fixture.source, env, jira.integrationBindingRef);
        await publishGeneratedDevRuntime(fixture.source, env, jira);
        const mmEnv = { ...env, AWP_DEV_MATTERMOST_ENABLED: "true" };
        await publishDevNetworkDeadlinePolicy(fixture.source, mmEnv, true, false);
        const evidence = await publishDevMattermostMembershipEvidence(fixture.source, mmEnv,
          { workspaceId, projectId, channelId: devMattermostChannelId });
        const mattermost = await publishDevMattermostConfiguration(fixture.source, mmEnv, evidence.ref);
        const oldDeployment = await publishGeneratedDevRuntime(fixture.source, mmEnv, jira, mattermost);
        const createEnv = { ...mmEnv, AWP_DEV_MM_JIRA_CREATE_ENABLED: "true" };
        const createRefs = await publishDevJiraConfiguration(fixture.source, createEnv, { includeMattermostCreate: true });
        const create = await publishDevJiraProjectBinding(fixture.source, createEnv,
          { connection: createRefs.connection, profile: createRefs.mmCreateProfile!, mapping: createRefs.mmCreateMapping! },
          { kind: "MATTERMOST_CREATE" });
        const upgraded = await publishGeneratedDevRuntime(fixture.source, createEnv, jira, mattermost, undefined, create);
        expect(upgraded.version).toBe(oldDeployment.version + 1);
        expect(upgraded.connectorBindings.map((entry) => entry.ref.id)).toEqual([
          "qa-jira-binding", "mm-jira-create-binding", "qa-mattermost-binding",
        ]);
        expect(upgraded.networkPolicyRef.id).toBe("qa-jira-assignee-network");
        const publications = await new PublishedDeploymentReferences(fixture.source, upgraded, 5000,
          { component: "api", env: createEnv }).load(upgraded, AbortSignal.timeout(5000));
        const vaultConfig = await generateDevCorporateVaultConfig(fixture.source, upgraded, createEnv);
        expect(() => parseCorporateVaultConfig(vaultConfig,
          { profile: "non-local", environmentScope: "NON_PROD", deployment: upgraded } as never,
          publications.publications, { component: "api", env: createEnv })).not.toThrow();
        const jiraCreate = vaultConfig.connectors.find((connector) => connector.grant.binding.ref.id ===
          "0f8d6676-95bd-4fc2-bda8-bf6d9f149107");
        expect(jiraCreate?.grant.binding.routes).toContainEqual({ method: "GET", path: "/rest/api/2/user",
          match: "EXACT", purpose: "CONNECTOR_READ" });
        expect(await publishGeneratedDevRuntime(fixture.source, createEnv, jira, mattermost, undefined, create)).toEqual(upgraded);
        const scope = { workspaceId, projectId };
        await expect(resolvePublishedQaProjectConfiguration(fixture.source, scope)).rejects.toThrow("QA_PROJECT_JIRA_BINDING_AMBIGUOUS");
        await expect(resolvePublishedQaProjectConfiguration(fixture.source, scope, { mattermostCreateBinding: true }))
          .resolves.toMatchObject({ bindingRef: { id: jira.integrationBindingRef.id }, profileRef: { id: refs.profile.id } });
        await fixture.source.query(`UPDATE project_integration_binding_revisions SET content=jsonb_set(content, '{key}', '"tampered"'::jsonb)
          WHERE workspace_id=$1 AND project_id=$2 AND header_id=$3 AND version=1`,
        [workspaceId, projectId, create.integrationBindingRef.id]);
        await expect(resolvePublishedQaProjectConfiguration(fixture.source, scope, { mattermostCreateBinding: true }))
          .rejects.toThrow("QA_PROJECT_JIRA_BINDING_AMBIGUOUS");
        await expect(publishGeneratedDevRuntime(fixture.source, mmEnv, jira, mattermost))
          .rejects.toThrow("DEV_MM_CREATE_SUSPENSION_CONFLICT");
        expect(await fixture.source.query(`SELECT current_published_version FROM project_integration_binding_headers
          WHERE workspace_id=$1 AND id=$2`, [workspaceId, create.integrationBindingRef.id]))
          .toEqual([{ current_published_version: 1 }]);
        const originalBinding = (await fixture.source.query(`SELECT content FROM project_integration_binding_revisions
          WHERE workspace_id=$1 AND header_id=$2 AND version=1`,
        [workspaceId, create.integrationBindingRef.id]))[0].content as Record<string, unknown>;
        await fixture.source.query(`UPDATE project_integration_binding_revisions SET content=$3
          WHERE workspace_id=$1 AND header_id=$2 AND version=1`,
        [workspaceId, create.integrationBindingRef.id, { ...originalBinding, key: "dev-mm-jira-create-project-binding" }]);
        const beforeRevision = await fixture.source.query(`SELECT * FROM project_integration_binding_revisions
          WHERE workspace_id=$1 AND header_id=$2 ORDER BY version`, [workspaceId, create.integrationBindingRef.id]);
        const states = ["PREPARED", "PRESENTED", "CONFIRMED", "DISPATCHING", "AMBIGUOUS", "CREATED", "NOT_SENT"];
        for (const [index, state] of states.entries()) {
          await fixture.source.query(`INSERT INTO dev_mm_create_drafts(id,workspace_id,project_id,principal_id,
            author_mm_user_id,channel_id,source_post_id,preview_channel_id,preview_post_id,preview_digest,
            confirmation_post_id,draft,draft_digest,state,jira_issue_key,expires_at)
            VALUES($1,$2,$3,$4,$5,$5,$5,$5,$5,$6,$5,'{}',$6,$7,$8,clock_timestamp()+interval '1 hour')`,
          [randomUUID(), workspaceId, projectId, "30000000-0000-4000-8000-000000000003",
            String(index + 1).padStart(26, "d"), "a".repeat(64), state, state === "CREATED" ? "RNDB2C-1" : null]);
        }
        const suspended = await publishGeneratedDevRuntime(fixture.source, mmEnv, jira, mattermost);
        expect(suspended.version).toBe(upgraded.version + 1);
        expect(suspended.connectorBindings).toEqual(oldDeployment.connectorBindings);
        await new PublishedDeploymentReferences(fixture.source, suspended, 5000, { component: "api", env: mmEnv })
          .load(suspended, AbortSignal.timeout(5000));
        await expect(loadDevQaJiraRefs(fixture.source, suspended, mmEnv)).resolves.toMatchObject({ bindingRef: jira.integrationBindingRef });
        await expect(resolvePublishedQaProjectConfiguration(fixture.source, scope))
          .resolves.toMatchObject({ bindingRef: { id: jira.integrationBindingRef.id, version: 1 } });
        expect(await fixture.source.query(`SELECT current_published_version FROM project_integration_binding_headers
          WHERE workspace_id=$1 AND id=$2`, [workspaceId, create.integrationBindingRef.id]))
          .toEqual([{ current_published_version: null }]);
        const draftStates = async () => await fixture.source.query(`SELECT state FROM dev_mm_create_drafts
          WHERE workspace_id=$1 AND project_id=$2 ORDER BY source_post_id`, [workspaceId, projectId]);
        const afterStates = ["CANCELLED", "CANCELLED", "NOT_SENT", "DISPATCHING", "AMBIGUOUS", "CREATED", "NOT_SENT"]
          .map((state) => ({ state }));
        expect(await draftStates()).toEqual(afterStates);
        const audits = async () => await fixture.source.query(`SELECT action,attributes FROM audit_events
          WHERE workspace_id=$1 AND action IN ('jira-binding.suspend','jira-binding.resume') ORDER BY occurred_at`, [workspaceId]) as { action: string; attributes: unknown }[];
        expect(await audits()).toHaveLength(1);
        expect(await publishGeneratedDevRuntime(fixture.source, mmEnv, jira, mattermost)).toEqual(suspended);
        expect(await audits()).toHaveLength(1);
        await expect(publishDevJiraProjectBinding(fixture.source, mmEnv,
          { connection: createRefs.connection, profile: createRefs.mmCreateProfile!, mapping: createRefs.mmCreateMapping! },
          { kind: "MATTERMOST_CREATE" })).rejects.toThrow("DEV_JIRA_BINDING_CONFLICT");
        const resumedBinding = await publishDevJiraProjectBinding(fixture.source, createEnv,
          { connection: createRefs.connection, profile: createRefs.mmCreateProfile!, mapping: createRefs.mmCreateMapping! },
          { kind: "MATTERMOST_CREATE" });
        expect(resumedBinding).toEqual(create);
        expect(await publishGeneratedDevRuntime(fixture.source, mmEnv, jira, mattermost)).toEqual(suspended);
        await expect(resolvePublishedQaProjectConfiguration(fixture.source, scope))
          .resolves.toMatchObject({ bindingRef: { id: jira.integrationBindingRef.id, version: 1 } });
        expect(await publishDevJiraProjectBinding(fixture.source, createEnv,
          { connection: createRefs.connection, profile: createRefs.mmCreateProfile!, mapping: createRefs.mmCreateMapping! },
          { kind: "MATTERMOST_CREATE" })).toEqual(create);
        const resumed = await publishGeneratedDevRuntime(fixture.source, createEnv, jira, mattermost, undefined, resumedBinding);
        expect(resumed.version).toBe(suspended.version + 1);
        expect(resumed.connectorBindings).toEqual(upgraded.connectorBindings);
        expect(await draftStates()).toEqual(afterStates);
        expect((await audits()).map((entry: { action: string }) => entry.action))
          .toEqual(["jira-binding.suspend", "jira-binding.resume", "jira-binding.suspend", "jira-binding.resume"]);
        expect(await fixture.source.query(`SELECT * FROM project_integration_binding_revisions
          WHERE workspace_id=$1 AND header_id=$2 ORDER BY version`, [workspaceId, create.integrationBindingRef.id]))
          .toEqual(beforeRevision);
        const assignmentEnv = { ...createEnv, AWP_DEV_MM_JIRA_ASSIGN_ENABLED: "true" };
        const assignmentGrant = async () => await fixture.source.query(`SELECT r.revoked_at AS role_revoked,e.revoked_at AS entitlement_revoked,
          r.row_version AS role_version,e.current_version AS entitlement_version,r.permissions AS role_permissions,e.permissions AS entitlement_permissions
          FROM role_assignments r JOIN project_entitlements e ON e.principal_id=r.principal_id AND e.workspace_id=r.workspace_id AND e.project_id=r.project_id
          WHERE r.id='82d3b226-9328-4b6e-b67b-0a291b45f342' AND e.id='82d3b226-9328-4b6e-b67b-0a291b45f343'`);
        const canAssign = async () => {
          const rows = await fixture.source.query("SELECT id FROM identities WHERE issuer='urn:awp:bootstrap' AND subject='dev-jira-connector'") as { id: string }[];
          const principalId = rows[0]!.id;
          const scope = { kind: "PROJECT" as const, workspaceId, projectId };
          const at = new Date();
          return new DenyByDefaultAuthorizationPolicy().decide({
            context: { scope, actor: { kind: "SERVICE", principalId, serviceKey: "dev-jira-connector" }, correlationId: "test", causationId: "test" },
            permission: "work-item.assign", resourceClassification: defaultClassificationCatalog.reference("INTERNAL"),
            facts: await new TypeOrmScopedAccessRepository(fixture.source).authorizationFacts(scope, principalId, at), at,
          }).allowed;
        };
        expect(await assignmentGrant()).toEqual([]);
        expect(await canAssign()).toBe(false);
        const withAssignment = await publishGeneratedDevRuntime(fixture.source, assignmentEnv, jira, mattermost, undefined, resumedBinding);
        expect(withAssignment.version).toBe(resumed.version + 1);
        expect(withAssignment.networkPolicyRef.id).toBe("qa-jira-assignment-network");
        expect(await assignmentGrant()).toMatchObject([{ role_revoked: null, entitlement_revoked: null,
          role_version: 1, entitlement_version: 1, role_permissions: ["work-item.assign"], entitlement_permissions: ["work-item.assign"] }]);
        expect(await canAssign()).toBe(true);
        expect(await publishGeneratedDevRuntime(fixture.source, assignmentEnv, jira, mattermost, undefined, resumedBinding)).toEqual(withAssignment);
        await new PublishedDeploymentReferences(fixture.source, withAssignment, 5000, { component: "api", env: assignmentEnv })
          .load(withAssignment, AbortSignal.timeout(5000));
        const rolledBack = await publishGeneratedDevRuntime(fixture.source, createEnv, jira, mattermost, undefined, resumedBinding);
        expect(rolledBack.version).toBe(withAssignment.version + 1);
        expect(rolledBack.networkPolicyRef).toEqual(resumed.networkPolicyRef);
        expect(await assignmentGrant()).toMatchObject([{ role_revoked: expect.any(Date), entitlement_revoked: expect.any(Date),
          role_version: 2, entitlement_version: 2 }]);
        expect(await canAssign()).toBe(false);
        expect(await publishGeneratedDevRuntime(fixture.source, createEnv, jira, mattermost, undefined, resumedBinding)).toEqual(rolledBack);
        const reenabled = await publishGeneratedDevRuntime(fixture.source, assignmentEnv, jira, mattermost, undefined, resumedBinding);
        expect(reenabled.version).toBe(rolledBack.version + 1);
        expect(await assignmentGrant()).toMatchObject([{ role_revoked: null, entitlement_revoked: null,
          role_version: 3, entitlement_version: 3 }]);
        expect(await canAssign()).toBe(true);
        const fullyDisabled = await publishGeneratedDevRuntime(fixture.source, mmEnv, jira, mattermost);
        expect(fullyDisabled.version).toBe(reenabled.version + 1);
        expect(fullyDisabled.networkPolicyRef).toEqual(suspended.networkPolicyRef);
        expect(fullyDisabled.connectorBindings).toEqual(suspended.connectorBindings);
        expect(await assignmentGrant()).toMatchObject([{ role_revoked: expect.any(Date), entitlement_revoked: expect.any(Date),
          role_version: 4, entitlement_version: 4 }]);
        expect(await canAssign()).toBe(false);
        const operations = await fixture.source.query(`SELECT operation FROM project_entitlement_revisions
          WHERE entitlement_id='82d3b226-9328-4b6e-b67b-0a291b45f343' ORDER BY version`);
        expect(operations).toEqual([{ operation: "GRANT" }, { operation: "REVOKE" }, { operation: "REPLACE" }, { operation: "REVOKE" }]);
        await fixture.source.query(`UPDATE role_assignments SET permissions='["work-item.assign","*"]'::jsonb
          WHERE id='82d3b226-9328-4b6e-b67b-0a291b45f342'`);
        await expect(publishGeneratedDevRuntime(fixture.source, mmEnv, jira, mattermost))
          .rejects.toThrow("DEV_RUNTIME_BOOTSTRAP_QA_GRANTS_CONFLICT");
        expect(await assignmentGrant()).toMatchObject([{ role_revoked: expect.any(Date), entitlement_revoked: expect.any(Date),
          role_version: 4, entitlement_version: 4 }]);
      } finally {
        rmSync(directory, { recursive: true, force: true });
        await stopUs3DatabaseFixture(fixture);
      }
    }, 120_000);
    it.each(POSTGRES_TEST_IMAGES)("publishes the deadline revision with PostgreSQL bigint row_version on %s", async (image) => {
      const fixture = await startUs3DatabaseFixture({ postgresImage: image });
      const directory = mkdtempSync(join(tmpdir(), "awp-jira-row-version-"));
      const path = join(directory, "workspace.json");
      const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
      const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
      try {
        await fixture.source.query("INSERT INTO workspaces(id,key,name,state) VALUES($1,'bootstrap-qa','QA','ACTIVE')", [workspaceId]);
        await fixture.source.query("INSERT INTO projects(id,workspace_id,key,name,state,classification_key) VALUES($1,$2,'bootstrap-qa','QA','ACTIVE','INTERNAL')", [projectId, workspaceId]);
        const original = loadWorkspaceInstallationConfig({ AWP_WORKSPACE_CONFIG_PATH: "infra/deploy/workspace.config.example.json" });
        writeFileSync(path, JSON.stringify(finalizeWorkspaceIdentityPolicy({ ...original, network: { ...original.network, validUntil: new Date(Date.now() + 3_600_000).toISOString() } })));
        const env = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev", AWP_QA_WITHOUT_PROVIDERS_DEV: "true", AWP_WORKSPACE_CONFIG_PATH: path, AWP_DEV_BOOTSTRAP_SSO_CIDRS: "192.0.2.1/32", AWP_DEV_BOOTSTRAP_VAULT_CIDRS: "172.18.0.143/32" };
        const previous = await publishDevJiraNetworkPolicy(fixture.source, env);
        const rows = await fixture.source.query("SELECT row_version FROM runtime_configuration_headers WHERE workspace_id=$1 AND configuration_id=$2", [workspaceId, previous.id]) as { row_version: unknown }[];
        expect(rows[0]?.row_version).toBe("1");
        const published = await publishDevNetworkDeadlinePolicy(fixture.source, env, false, false);
        expect(published.version).toBe(2);
        const updated = await fixture.source.query("SELECT current_version,row_version FROM runtime_configuration_headers WHERE workspace_id=$1 AND configuration_id=$2", [workspaceId, previous.id]) as { current_version: number; row_version: unknown }[];
        expect(updated).toEqual([{ current_version: 2, row_version: "2" }]);
        expect(await publishDevNetworkDeadlinePolicy(fixture.source, env, false, false)).toEqual(published);
      } finally {
        rmSync(directory, { recursive: true, force: true });
        await stopUs3DatabaseFixture(fixture);
      }
    }, 120_000);
    it.each(POSTGRES_TEST_IMAGES)(
      "publishes once with service audit and rejects drift on %s",
      async (image) => {
        const fixture = await startUs3DatabaseFixture({ postgresImage: image });
        const directory = mkdtempSync(join(tmpdir(), "awp-jira-network-"));
        const path = join(directory, "workspace.json");
        const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
        const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
        try {
          await fixture.source.query(
            "INSERT INTO workspaces(id,key,name,state) VALUES($1,'bootstrap-qa','QA','ACTIVE')",
            [workspaceId],
          );
          await fixture.source.query(
            "INSERT INTO projects(id,workspace_id,key,name,state,classification_key) VALUES($1,$2,'bootstrap-qa','QA','ACTIVE','INTERNAL')",
            [projectId, workspaceId],
          );
          const original = loadWorkspaceInstallationConfig({
            AWP_WORKSPACE_CONFIG_PATH: "infra/deploy/workspace.config.example.json",
          });
          const validUntil = new Date(Date.now() + 3_600_000).toISOString();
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
                  validUntil,
                },
              }),
            ),
          );
          const env = {
            AWP_ENVIRONMENT: "NON_PROD",
            AWP_SUPERADMIN_ENVIRONMENT: "dev",
            AWP_QA_WITHOUT_PROVIDERS_DEV: "true",
            AWP_WORKSPACE_CONFIG_PATH: path,
            AWP_DEV_BOOTSTRAP_SSO_CIDRS: "192.0.2.1/32",
            AWP_DEV_BOOTSTRAP_VAULT_CIDRS: "172.18.0.143/32",
            AWP_RUNTIME_IMAGE_DIGEST: `sha256:${"a".repeat(64)}`,
          };
          const ref = await publishDevJiraNetworkPolicy(fixture.source, env);
          await expect(
            publishDevJiraConfiguration(fixture.source, { ...env, AWP_ENVIRONMENT: "PROD" }),
          ).rejects.toThrow("DEV_JIRA_PUBLICATION_ENVIRONMENT_DENIED");
          await expect(
            publishDevJiraConfiguration(fixture.source, {
              ...env,
              AWP_SUPERADMIN_ENVIRONMENT: "prod",
            }),
          ).rejects.toThrow("DEV_JIRA_PUBLICATION_ENVIRONMENT_DENIED");
          expect(devJiraPublicationReady(env, {})).toBe(false);
          const published = await publishDevJiraConfiguration(fixture.source, env);
          const snapshot = async () =>
            fixture.source.query(
              "SELECT action,actor,attributes FROM audit_events WHERE workspace_id=$1 AND action IN ('jira-demo-artifact.bootstrap','jira-configuration.bootstrap') ORDER BY action,attributes::text",
              [workspaceId],
            );
          const publicationAudits = (await snapshot()) as { actor: { kind: string } }[];
          expect(publicationAudits).toHaveLength(7);
          expect(
            publicationAudits.every(
              (row: { actor: { kind: string } }) => row.actor.kind === "SERVICE",
            ),
          ).toBe(true);
          const artifacts = (await fixture.source.query(
            "SELECT configuration_id,content_hash,semantic_body FROM runtime_configuration_revisions WHERE workspace_id=$1 AND configuration_id LIKE 'qa-jira-demo-%'",
            [workspaceId],
          )) as {
            configuration_id: string;
            content_hash: `sha256:${string}`;
            semantic_body: { document: { template: string; schema: unknown } };
          }[];
          expect(artifacts).toHaveLength(4);
          const byId = Object.fromEntries(artifacts.map((row) => [row.configuration_id, row]));
          const artifactRef = (id: string) => ({
            id,
            version: 1,
            contentHash: byId[id]!.content_hash,
          });
          const readyRefs = {
            mapping: published.mapping,
            jql: artifactRef("qa-jira-demo-jql"),
            transitionInput: artifactRef("qa-jira-demo-transition-input"),
            safetyEvidence: artifactRef("qa-jira-demo-safety"),
            riskAcceptance: artifactRef("qa-jira-demo-risk"),
          };
          expect(devJiraPublicationReady(env, readyRefs)).toBe(true);
          expect(devJiraPublicationReady({ ...env, AWP_ENVIRONMENT: "PROD" }, readyRefs)).toBe(
            false,
          );
          expect(
            devJiraPublicationReady({ ...env, AWP_SUPERADMIN_ENVIRONMENT: "prod" }, readyRefs),
          ).toBe(false);
          expect(
            devJiraPublicationReady(env, {
              ...readyRefs,
              riskAcceptance: {
                ...readyRefs.riskAcceptance,
                contentHash: `sha256:${"0".repeat(64)}`,
              },
            }),
          ).toBe(false);
          expect(byId["qa-jira-demo-jql"]!.semantic_body.document.template).toContain(
            'labels = "awp-p-{projectId}" AND labels = "awp-{draftId}"',
          );
          expect(byId["qa-jira-demo-transition-input"]!.semantic_body.document.schema).toEqual({
            type: "object",
            properties: {},
            additionalProperties: false,
          });
          const [profile] = (await fixture.source.query(
            "SELECT version,content FROM connector_profile_revisions WHERE workspace_id=$1 AND header_id=$2",
            [workspaceId, published.profile.id],
          )) as {
            version: number;
            content: {
              profileConfiguration: {
                schemaRef: unknown;
                value: {
                  transitionMappings: unknown;
                  createJqlScope: { contentHash: string };
                  transitionInputSchemaRef: unknown;
                  concurrency: { safetyEvidenceRef: unknown; riskAcceptanceRef: unknown };
                };
              };
              capabilityConfigurations: { operations: { operation: string }[] }[];
            };
          }[];
          expect(published.profile.version).toBe(1);
          if (!profile) throw new Error("DEMO_PROFILE_REQUIRED");
          expect(profile.version).toBe(1);
          expect(profile.content.profileConfiguration.schemaRef).toMatchObject({
            id: "urn:awp:schemas:jira:qa-request-profile:v2",
            version: 2,
          });
          expect(
            profile.content.capabilityConfigurations[0]!.operations.map(
              (operation: { operation: string }) => operation.operation,
            ),
          ).toEqual(["request.create", "request.read"]);
          const value = profile.content.profileConfiguration.value;
          expect(value.transitionMappings).toEqual([]);
          expect(value.createJqlScope.contentHash).toBe(byId["qa-jira-demo-jql"]!.content_hash);
          for (const [field, id] of [
            ["transitionInputSchemaRef", "qa-jira-demo-transition-input"],
            ["safetyEvidenceRef", "qa-jira-demo-safety"],
            ["riskAcceptanceRef", "qa-jira-demo-risk"],
          ] as const) {
            const ref =
              field === "transitionInputSchemaRef" ? value[field] : value.concurrency[field];
            expect(ref).toEqual({ id, version: 1, contentHash: byId[id]!.content_hash });
          }
          expect(await publishDevJiraConfiguration(fixture.source, env)).toEqual(published);
          expect(await snapshot()).toEqual(publicationAudits);
          await fixture.source.query(
            "UPDATE connector_profile_revisions SET content=jsonb_set(content, '{key}', to_jsonb($3::text)) WHERE workspace_id=$1 AND header_id=$2 AND version=1",
            [workspaceId, published.profile.id, "conflicting-profile"],
          );
          await expect(publishDevJiraConfiguration(fixture.source, env)).rejects.toThrow(
            "DEV_JIRA_PUBLICATION_CONFLICT",
          );
          await fixture.source.query(
            "UPDATE connector_profile_revisions SET content=$3 WHERE workspace_id=$1 AND header_id=$2 AND version=1",
            [workspaceId, published.profile.id, profile.content],
          );
          expect(await publishDevJiraConfiguration(fixture.source, env)).toEqual(published);
          expect(await snapshot()).toEqual(publicationAudits);
          await expect(
            publishDevJiraProjectBinding(
              fixture.source,
              { ...env, AWP_ENVIRONMENT: "PROD" },
              published,
            ),
          ).rejects.toThrow("DEV_JIRA_BINDING_ENVIRONMENT_DENIED");
          await expect(
            publishDevJiraProjectBinding(
              fixture.source,
              { ...env, AWP_SUPERADMIN_ENVIRONMENT: "prod" },
              published,
            ),
          ).rejects.toThrow("DEV_JIRA_BINDING_ENVIRONMENT_DENIED");
          const binding = await publishDevJiraProjectBinding(fixture.source, env, published);
          expect(binding.document.projects[0]).toMatchObject({
            projectId,
            integrationBindingRef: binding.integrationBindingRef,
            profileRef: published.profile,
            connectionRef: published.connection,
          });
          expect(await publishDevJiraProjectBinding(fixture.source, env, published)).toEqual(
            binding,
          );
          const bindingAudits = (await fixture.source.query(
            "SELECT actor, action FROM audit_events WHERE workspace_id=$1 AND action IN ('jira-binding.bootstrap','jira-runtime-binding.bootstrap')",
            [workspaceId],
          )) as { actor: { kind: string } }[];
          expect(bindingAudits).toHaveLength(2);
          expect(
            bindingAudits.every((row: { actor: { kind: string } }) => row.actor.kind === "SERVICE"),
          ).toBe(true);
          const qaPolicies = await publishDevQaPolicies(fixture.source, env);
          expect(await publishDevQaPolicies(fixture.source, env)).toEqual(qaPolicies);
          await expect(
            publishDevQaPolicies(fixture.source, { ...env, AWP_ENVIRONMENT: "PROD" }),
          ).rejects.toThrow("DEV_QA_POLICY_ENVIRONMENT_DENIED");
          await expect(
            publishDevQaPolicies(fixture.source, { ...env, AWP_SUPERADMIN_ENVIRONMENT: "prod" }),
          ).rejects.toThrow("DEV_QA_POLICY_ENVIRONMENT_DENIED");
          const qaAudits = (await fixture.source.query(
            "SELECT actor,attributes FROM audit_events WHERE workspace_id=$1 AND action IN ('qa-demo-revision.bootstrap','qa-demo-policy.bootstrap')",
            [workspaceId],
          )) as { actor: { kind: string }; attributes: { demo: boolean } }[];
          expect(qaAudits).toHaveLength(5);
          expect(qaAudits.every((row) => row.actor.kind === "SERVICE" && row.attributes.demo)).toBe(
            true,
          );
          await seedDevPilotFixture(fixture.source, env, binding.integrationBindingRef);
          const deployment = await publishGeneratedDevRuntime(fixture.source, env, binding);
          expect(deployment.networkPolicyRef).toEqual(
            generateDevNetworkDeadlinePolicy(env, false, false).ref,
          );
          const networkRevisionsBeforeRepeat = await fixture.source.query(
            "SELECT version,content_hash,publication_hash FROM runtime_configuration_revisions WHERE workspace_id=$1 AND configuration_id=$2 ORDER BY version",
            [workspaceId, ref.id],
          );
          expect(await publishGeneratedDevRuntime(fixture.source, env, binding)).toEqual(
            deployment,
          );
          expect(
            await fixture.source.query(
              "SELECT version,content_hash,publication_hash FROM runtime_configuration_revisions WHERE workspace_id=$1 AND configuration_id=$2 ORDER BY version",
              [workspaceId, ref.id],
            ),
          ).toEqual(networkRevisionsBeforeRepeat);
          expect(deployment.connectorBindings).toEqual([{ provider: "jira", ref: binding.ref }]);
          const references = new PublishedDeploymentReferences(fixture.source, deployment, 5000, {
            component: "api",
            env,
          });
          const approved = await references.load(deployment, new AbortController().signal);
          const vaultConfig = await generateDevCorporateVaultConfig(
            fixture.source,
            deployment,
            env,
          );
          expect(vaultConfig.connectors).toHaveLength(1);
          expect(vaultConfig.connectors[0]!.grant.serviceIdentity.subject).toBe(
            "dev-jira-connector",
          );
          expect(() =>
            parseCorporateVaultConfig(
              vaultConfig,
              { profile: "non-local", environmentScope: "NON_PROD", deployment } as never,
              approved.publications,
              { component: "api", env },
            ),
          ).not.toThrow();
          expect(() =>
            parseCorporateVaultConfig(
              { ...vaultConfig, deploymentPolicyHash: `sha256:${"0".repeat(64)}` },
              { profile: "non-local", environmentScope: "NON_PROD", deployment } as never,
              approved.publications,
              { component: "api", env },
            ),
          ).toThrow("CORPORATE_VAULT_CONFIG_INVALID");

          await expect(loadDevQaJiraRefs(fixture.source, deployment, env)).resolves.toEqual({
            bindingRef: binding.integrationBindingRef,
            profileRef: published.profile,
            mappingRef: published.mapping,
            connectionRef: published.connection,
          });
          for (const deniedEnv of [
            { ...env, AWP_ENVIRONMENT: "PROD" },
            { ...env, AWP_SUPERADMIN_ENVIRONMENT: "prod" },
          ]) {
            await expect(loadDevQaJiraRefs(fixture.source, deployment, deniedEnv)).rejects.toThrow(
              "CORPORATE_QA_DEV_JIRA_REFS_INVALID",
            );
          }

          await expect(
            assertDevJiraBinding(fixture.source, deployment, approved.publications),
          ).resolves.toBeUndefined();
          await expect(
            assertDevJiraBinding(
              fixture.source,
              { ...deployment, connectorBindings: [] },
              approved.publications,
            ),
          ).rejects.toThrow("CORPORATE_QA_DEV_JIRA_BINDING_INVALID");
          await expect(
            assertDevJiraBinding(
              fixture.source,
              {
                ...deployment,
                connectorBindings: [{ ...deployment.connectorBindings[0]!, provider: "gitlab" }],
              },
              approved.publications,
            ),
          ).rejects.toThrow("CORPORATE_QA_DEV_JIRA_BINDING_INVALID");
          await expect(
            assertDevJiraBinding(
              fixture.source,
              {
                ...deployment,
                connectorBindings: [
                  deployment.connectorBindings[0]!,
                  deployment.connectorBindings[0]!,
                ],
              },
              approved.publications,
            ),
          ).rejects.toThrow("CORPORATE_QA_DEV_JIRA_BINDING_INVALID");
          await expect(
            assertDevJiraBinding(
              fixture.source,
              {
                ...deployment,
                projectIds: ["20000000-0000-4000-8000-000000000001"],
              },
              approved.publications,
            ),
          ).rejects.toThrow("CORPORATE_QA_DEV_JIRA_BINDING_INVALID");
          const wrongEndpoint = approved.publications.map((item) =>
            item.kind !== "CONNECTOR_BINDING"
              ? item
              : {
                  ...item,
                  document: {
                    ...item.document,
                    projects: (item.document.projects as Record<string, unknown>[]).map(
                      (project) => ({ ...project, endpoint: "https://other.example" }),
                    ),
                  },
                },
          );
          await expect(
            assertDevJiraBinding(fixture.source, deployment, wrongEndpoint),
          ).rejects.toThrow("CORPORATE_QA_DEV_JIRA_BINDING_INVALID");
          await expect(
            references.assertCurrent(deployment, new AbortController().signal),
          ).resolves.toEqual({
            validUntil,
          });

          const mmCreate = await publishDevJiraConfiguration(fixture.source, env, { includeMattermostCreate: true });
          expect(mmCreate.mmCreateMapping).toBeDefined();
          expect(mmCreate.mmCreateProfile).toBeDefined();
          expect(mmCreate.mapping).toEqual(published.mapping);
          expect(mmCreate.profile).toEqual(published.profile);
          const [mmMapping] = await fixture.source.query(
            "SELECT content FROM connector_mapping_revisions WHERE workspace_id=$1 AND header_id=$2 AND version=1",
            [workspaceId, mmCreate.mmCreateMapping!.id],
          );
          const [mmProfile] = await fixture.source.query(
            "SELECT content FROM connector_profile_revisions WHERE workspace_id=$1 AND header_id=$2 AND version=1",
            [workspaceId, mmCreate.mmCreateProfile!.id],
          );
          expect(mmProfile.content.mappingRef).toEqual(mmCreate.mmCreateMapping);
          expect(readDevMmCreateTarget({ profile: mmProfile.content, mapping: mmMapping.content }))
            .toMatchObject({ projectKey: "RNDB2C", requiredLabel: "awp" });
          const withMmAudits = await snapshot();
          expect(withMmAudits).toHaveLength(9);
          expect(await publishDevJiraConfiguration(fixture.source, env, { includeMattermostCreate: true })).toEqual(mmCreate);
          expect(await snapshot()).toEqual(withMmAudits);
          const mmRefs = { connection: mmCreate.connection, mapping: mmCreate.mmCreateMapping!, profile: mmCreate.mmCreateProfile! };
          await expect(publishDevJiraProjectBinding(fixture.source, env, mmRefs))
            .rejects.toThrow("DEV_JIRA_BINDING_REFERENCE_CONFLICT");
          await expect(publishDevJiraProjectBinding(fixture.source, env, published, { kind: "MATTERMOST_CREATE" }))
            .rejects.toThrow("DEV_JIRA_BINDING_REFERENCE_CONFLICT");
          const mmBinding = await publishDevJiraProjectBinding(fixture.source, env, mmRefs, { kind: "MATTERMOST_CREATE" });
          expect(mmBinding.ref.id).toBe("mm-jira-create-binding");
          expect(mmBinding.integrationBindingRef.id).not.toBe(binding.integrationBindingRef.id);
          expect(mmBinding.document.projects[0]).toMatchObject({ projectId, profileRef: mmRefs.profile,
            connectionRef: mmRefs.connection, integrationBindingRef: mmBinding.integrationBindingRef });
          expect(await publishDevJiraProjectBinding(fixture.source, env, mmRefs, { kind: "MATTERMOST_CREATE" }))
            .toEqual(mmBinding);
          expect(await publishDevJiraProjectBinding(fixture.source, env, published)).toEqual(binding);
          await fixture.source.query(
            "UPDATE connector_mapping_revisions SET content=jsonb_set(content, '{key}', to_jsonb($3::text)) WHERE workspace_id=$1 AND header_id=$2 AND version=1",
            [workspaceId, mmRefs.mapping.id, "conflicting-mm-mapping"],
          );
          await expect(publishDevJiraProjectBinding(fixture.source, env, mmRefs, { kind: "MATTERMOST_CREATE" }))
            .rejects.toThrow("DEV_JIRA_BINDING_REFERENCE_CONFLICT");
          await fixture.source.query(
            "UPDATE connector_mapping_revisions SET content=$3 WHERE workspace_id=$1 AND header_id=$2 AND version=1",
            [workspaceId, mmRefs.mapping.id, mmMapping.content],
          );

          await fixture.source.query(
            "UPDATE connection_headers SET key='conflicting-demo-connection' WHERE id=$1",
            [published.connection.id],
          );
          await expect(publishDevJiraConfiguration(fixture.source, env)).rejects.toThrow(
            "DEV_JIRA_PUBLICATION_CONFLICT",
          );
          expect(await snapshot()).toEqual(withMmAudits);
          const records = async () =>
            await fixture.source.query(
              "SELECT semantic_body FROM runtime_configuration_revisions WHERE workspace_id=$1 AND configuration_id=$2 ORDER BY version",
              [workspaceId, ref.id],
            );
          const before = await records();
          expect(before).toHaveLength(2);
          expect(before[0].semantic_body.document.endpoints).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                origin: "https://tasks.sberdevices.ru",
                addressRanges: ["10.135.255.197/32"],
              }),
              expect.objectContaining({
                origin: "https://vault.dev.sberdevices.ru",
                addressRanges: ["172.18.0.143/32"],
              }),
            ]),
          );
          const audits = await fixture.source.query(
            "SELECT actor,attributes FROM audit_events WHERE workspace_id=$1 AND action='runtime-config.bootstrap' AND attributes->>'kind'='NETWORK_POLICY'",
            [workspaceId],
          );
          expect(audits).toHaveLength(2);
          expect(audits).toContainEqual(
            expect.objectContaining({
              actor: expect.objectContaining({
                kind: "SERVICE",
                serviceKey: "dev-runtime-bootstrap",
              }),
              attributes: { kind: "NETWORK_POLICY", ref },
            }),
          );
          await expect(
            publishDevJiraNetworkPolicy(fixture.source, {
              ...env,
              AWP_DEV_BOOTSTRAP_SSO_CIDRS: "192.0.2.2/32",
            }),
          ).rejects.toThrow("DEV_JIRA_NETWORK_POLICY_CONFLICT");
          await expect(
            publishDevJiraNetworkPolicy(fixture.source, {
              ...env,
              AWP_SUPERADMIN_ENVIRONMENT: "prod",
            }),
          ).rejects.toThrow("DEV_RUNTIME_BOOTSTRAP_ENVIRONMENT_DENIED");
          await expect(
            publishDevJiraNetworkPolicy(fixture.source, {
              ...env,
              AWP_ENVIRONMENT: "PROD",
            }),
          ).rejects.toThrow("DEV_RUNTIME_BOOTSTRAP_ENVIRONMENT_DENIED");
          await expect(
            publishDevJiraNetworkPolicy(fixture.source, {
              ...env,
              AWP_DEV_BOOTSTRAP_VAULT_CIDRS: "192.0.2.3/32",
            }),
          ).rejects.toThrow("DEV_JIRA_VAULT_CIDR_INVALID");
          await expect(
            publishDevJiraNetworkPolicy(fixture.source, {
              ...env,
              AWP_DEV_BOOTSTRAP_VAULT_CIDRS: "",
            }),
          ).rejects.toThrow("DEV_RUNTIME_BOOTSTRAP_VAULT_CIDRS_REQUIRED");
          expect(await records()).toEqual(before);
          const upgraded = await publishDevNetworkDeadlinePolicy(fixture.source, env, false, false);
          expect(upgraded.version).toBe(2);
          const revisions = await records();
          expect(revisions).toHaveLength(2);
          expect(revisions).toEqual(before);
          expect(revisions[1].semantic_body.document).toEqual({
            ...before[0].semantic_body.document,
            deadlineMs: 25_000,
          });
          expect(await publishDevNetworkDeadlinePolicy(fixture.source, env, false, false)).toEqual(
            upgraded,
          );
          expect(await records()).toEqual(revisions);
          await expect(
            publishDevNetworkDeadlinePolicy(
              fixture.source,
              { ...env, AWP_DEV_BOOTSTRAP_SSO_CIDRS: "192.0.2.2/32" },
              false,
              false,
            ),
          ).rejects.toThrow("DEV_JIRA_NETWORK_POLICY_CONFLICT");
          await expect(
            publishDevNetworkDeadlinePolicy(
              fixture.source,
              { ...env, AWP_ENVIRONMENT: "PROD" },
              false,
              false,
            ),
          ).rejects.toThrow("DEV_RUNTIME_BOOTSTRAP_ENVIRONMENT_DENIED");
          expect(await records()).toEqual(revisions);
          const mattermostEnv = { ...env, AWP_DEV_MATTERMOST_ENABLED: "true" };
          const mattermostUpgrade = await publishDevNetworkDeadlinePolicy(fixture.source, mattermostEnv, true, false);
          expect(mattermostUpgrade.version).toBe(3);
          const withMattermost = await records();
          expect((withMattermost as unknown[]).slice(0, 2)).toEqual(revisions);
          expect(withMattermost[2].semantic_body.document.deadlineMs).toBe(25_000);
          expect(await publishDevNetworkDeadlinePolicy(fixture.source, mattermostEnv, true, false)).toEqual(mattermostUpgrade);
          expect(await records()).toEqual(withMattermost);
          const evidence = await publishDevMattermostMembershipEvidence(fixture.source, mattermostEnv,
            { workspaceId, projectId, channelId: devMattermostChannelId });
          const mattermost = await publishDevMattermostConfiguration(fixture.source, mattermostEnv, evidence.ref);
          const createEnv = { ...mattermostEnv, AWP_DEV_MM_JIRA_CREATE_ENABLED: "true" };
          const pairDeployment = { ...deployment, connectorBindings: [
            { provider: "jira" as const, ref: mmBinding.ref },
            { provider: "mattermost" as const, ref: mattermost.ref },
            { provider: "jira" as const, ref: binding.ref },
          ] };
          const pairPublications = [...approved.publications,
            { kind: "CONNECTOR_BINDING" as const, ref: mattermost.ref, document: mattermost.document },
            { kind: "CONNECTOR_BINDING" as const, ref: mmBinding.ref, document: mmBinding.document },
          ] as typeof approved.publications;
          await expect(assertDevJiraBinding(fixture.source, pairDeployment, pairPublications, createEnv))
            .resolves.toBeUndefined();
          await expect(assertDevJiraBinding(fixture.source, pairDeployment, pairPublications, mattermostEnv))
            .rejects.toThrow("CORPORATE_QA_DEV_JIRA_BINDING_INVALID");
          await fixture.source.query(
            "UPDATE connector_mapping_revisions SET content=jsonb_set(content, '{key}', to_jsonb($3::text)) WHERE workspace_id=$1 AND header_id=$2 AND version=1",
            [workspaceId, mmRefs.mapping.id, "conflicting-mm-mapping"],
          );
          await expect(assertDevJiraBinding(fixture.source, pairDeployment, pairPublications, createEnv))
            .rejects.toThrow("CORPORATE_QA_DEV_JIRA_BINDING_INVALID");
        } finally {
          rmSync(directory, { recursive: true, force: true });
          await stopUs3DatabaseFixture(fixture);
        }
      },
      120_000,
    );
  },
);
