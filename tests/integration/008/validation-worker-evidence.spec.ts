import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { assertDevJiraEvidenceExists } from "../../../apps/api/src/extensions/dev-jira-evidence.ts";
import { currentAuthority } from "../../../apps/api/src/extensions/onboarding/durable-http.ts";
import { DurableValidationHttpApplication } from "../../../apps/api/src/extensions/onboarding/validation.application.ts";
import { QaSessionGuard } from "../../../apps/api/src/extensions/qa-api-authorization.ts";
import { QaPackController } from "../../../apps/api/src/extensions/qa-pack.controller.ts";
import { createDevJiraMaintenance } from "../../../apps/worker/src/dev-jira-maintenance.ts";
import { ProjectBindingRepository } from "../../../packages/platform-persistence-typeorm/src/project-binding.repository.ts";
import { activateQaDemoCreateOnly } from "../../../packages/runtime-composition/src/bootstrap/qa-demo-create-only.ts";
import { finalizeWorkspaceIdentityPolicy } from "../../../packages/runtime-composition/src/bootstrap/workspace-identity-policy.ts";
import { loadWorkspaceInstallationConfig } from "../../../packages/runtime-composition/src/bootstrap/workspace-installation.ts";
import { createSafeCapabilityProbe } from "../../../packages/runtime-composition/src/onboarding/capability-probes.ts";
import { createRequestedCapabilityProbeWorker } from "../../../packages/runtime-composition/src/onboarding/requested-probe-worker.ts";
import { TypeOrmCorporateConnectorAuthority } from "../../../packages/runtime-composition/src/pilot/connector-authority.ts";
import { createCorporateProbeAuthorization } from "../../../packages/runtime-composition/src/pilot/corporate-probe-authority.ts";
import { createCorporateProbeObserver } from "../../../packages/runtime-composition/src/pilot/corporate-probe-observer.ts";
import { PublishedDeploymentReferences } from "../../../packages/runtime-composition/src/pilot/published-deployment-references.ts";
import { parseCorporateVaultConfig } from "../../../packages/runtime-composition/src/security/corporate-vault-config.ts";
import { localPersonaIds } from "../../../packages/runtime-composition/src/seed/local-seed.ts";
import { generateDevCorporateVaultConfig } from "../../../tools/deploy/dev-corporate-vault-config.mts";
import { publishDevJiraProjectBinding } from "../../../tools/deploy/dev-jira-binding.mts";
import { publishDevJiraNetworkPolicy } from "../../../tools/deploy/dev-jira-network-bootstrap.mts";
import { publishDevJiraConfiguration } from "../../../tools/deploy/dev-jira-publication.mts";
import { publishGeneratedDevRuntime } from "../../../tools/deploy/dev-runtime-bootstrap.mts";
import { startBindingHttpFixture } from "../../support/007-binding-http-fixture.ts";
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

afterEach(() => vi.unstubAllEnvs());

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")(
  "validation to worker evidence",
  () => {
    it.each(POSTGRES_TEST_IMAGES)(
      "persists create evidence only after the worker processes validation on %s",
      async (image) => {
        const fixture = await startBindingHttpFixture(image, "SHADOW", {
          validationCapability: true,
        });
        try {
          const binding = await fixture.coreDraft();
          const response = await fixture.send(
            `bindings/${binding.id}/validate`,
            {
              bindingVersion: binding.version,
              bindingContentHash: binding.contentHash,
              probeKeys: ["jira-qa-request-authority"],
            },
            "validate-jira-evidence",
            1,
          );
          expect(response).toMatchObject({ status: 201, body: { outcome: "VALID" } });
          const evidence = async () =>
            await fixture.source.query(
              "SELECT operation,semantic_body FROM capability_probe_results WHERE workspace_id=$1 AND project_id=$2 AND binding_ref->>'id'=$3 ORDER BY operation",
              [fixture.scope.workspaceId, fixture.scope.projectId, binding.id],
            );
          expect(await evidence()).toEqual([]);
          const observed: string[] = [];
          const worker = createRequestedCapabilityProbeWorker(fixture.source, {
            deadlineMs: 1000,
            validForMs: 120_000,
            authorize: async () => true,
            observe: async (target) => {
              observed.push(target.operation);
              return { status: "AVAILABLE", safeIssueCodes: [] };
            },
          });
          expect(await worker.run()).toEqual({ completed: 1, rejected: 0, probes: 2 });
          expect(observed).toContain("request.create");
          const rows = (await evidence()) as {
            operation: string;
            semantic_body: { operation: string; status: string };
          }[];
          expect(rows).toHaveLength(2);
          expect(
            rows.find((row) => row.operation === "request.create")?.semantic_body,
          ).toMatchObject({ operation: "request.create", status: "AVAILABLE" });
        } finally {
          await fixture.close();
        }
      },
      120_000,
    );
    it.each(POSTGRES_TEST_IMAGES)(
      "validates the published demo LABEL binding and records create and read evidence on %s",
      async (image) => {
        const fixture = await startBindingHttpFixture(image);
        const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
        const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
        const env = {
          AWP_ENVIRONMENT: "NON_PROD",
          AWP_SUPERADMIN_ENVIRONMENT: "dev",
          AWP_QA_WITHOUT_PROVIDERS_DEV: "true",
          AWP_WORKSPACE_CONFIG_PATH: join(fixture.directory, "demo-workspace.json"),
          AWP_DEV_BOOTSTRAP_SSO_CIDRS: "192.0.2.1/32",
          AWP_DEV_BOOTSTRAP_VAULT_CIDRS: "172.18.0.143/32",
          AWP_RUNTIME_IMAGE_DIGEST: `sha256:${"a".repeat(64)}`,
        };
        vi.stubEnv("AWP_ENVIRONMENT", env.AWP_ENVIRONMENT);
        vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", env.AWP_SUPERADMIN_ENVIRONMENT);
        try {
          const source = fixture.source;
          await source.query(
            "INSERT INTO workspaces(id,key,name,state) VALUES($1,'bootstrap-qa','QA','ACTIVE')",
            [workspaceId],
          );
          await source.query(
            "INSERT INTO projects(id,workspace_id,key,name,state,classification_key) VALUES($1,$2,'bootstrap-qa','QA','ACTIVE','INTERNAL')",
            [projectId, workspaceId],
          );
          // Copy local personas' existing grants only inside the disposable PostgreSQL fixture.
          for (const persona of ["integration-admin.alpha", "requester.alpha"] as const) {
            const principal = localPersonaIds[persona]!;
            await source.query(
              "INSERT INTO workspace_memberships(id,workspace_id,principal_id,state,valid_from) VALUES($1,$2,$3,'ACTIVE',clock_timestamp())",
              [randomUUID(), workspaceId, principal],
            );
            await source.query(
              `INSERT INTO role_assignments(id,workspace_id,project_id,principal_id,role_key,effect,permissions,valid_from,project_access_scope,classification_ceiling_key)
              SELECT $1,$2,$3,principal_id,role_key,effect,permissions,clock_timestamp(),'SELECTED_PROJECTS',classification_ceiling_key FROM role_assignments
              WHERE workspace_id=$4 AND principal_id=$5 AND (project_id=$6 OR (project_id IS NULL AND role_key='system-administrator')) AND role_key IN ('system-administrator','requester')`,
              [
                randomUUID(),
                workspaceId,
                projectId,
                fixture.scope.workspaceId,
                principal,
                fixture.scope.projectId,
              ],
            );
            await source.query(
              `INSERT INTO project_entitlements(id,workspace_id,project_id,principal_id,effect,classification_ceiling_key,permissions,valid_from)
              SELECT $1,$2,$3,principal_id,effect,classification_ceiling_key,permissions,clock_timestamp() FROM project_entitlements
              WHERE workspace_id=$4 AND principal_id=$5 AND project_id=$6`,
              [
                randomUUID(),
                workspaceId,
                projectId,
                fixture.scope.workspaceId,
                principal,
                fixture.scope.projectId,
              ],
            );
          }
          await source.query(
            "INSERT INTO identities(id,issuer,subject,kind,display_name) VALUES($1,'urn:awp:bootstrap','qa-workspace','SERVICE','QA bootstrap') ON CONFLICT (issuer,subject) DO NOTHING",
            [randomUUID()],
          );
          await source.query(
            `INSERT INTO workspace_work_types(id,workspace_id,work_type_key,active_definition_id,intake_state,changed_by,changed_at,reason)
            SELECT $1,$2,work_type_key,active_definition_id,intake_state,changed_by,clock_timestamp(),'test demo' FROM workspace_work_types WHERE workspace_id=$3 AND work_type_key='qa.validation'`,
            [randomUUID(), workspaceId, fixture.scope.workspaceId],
          );
          await activateQaDemoCreateOnly(source, workspaceId, env);
          const original = loadWorkspaceInstallationConfig({
            AWP_WORKSPACE_CONFIG_PATH: "infra/deploy/workspace.config.example.json",
          });
          writeFileSync(
            env.AWP_WORKSPACE_CONFIG_PATH,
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
          await publishDevJiraNetworkPolicy(source, env);
          const published = await publishDevJiraConfiguration(source, env);
          expect(published.profile.version).toBe(1);
          const binding = await publishDevJiraProjectBinding(source, env, published);
          await seedDevPilotFixture(source, env, binding.integrationBindingRef, "SHADOW");
          const deployment = await publishGeneratedDevRuntime(source, env, binding);
          const environment = {
            profile: "non-local",
            environmentScope: "NON_PROD",
            deployment,
          } as const;
          const references = new PublishedDeploymentReferences(source, deployment, 5000, {
            component: "api",
            env,
          });
          const approved = await references.load(deployment, new AbortController().signal);
          const config = parseCorporateVaultConfig(
            await generateDevCorporateVaultConfig(source, deployment, env),
            environment as never,
            approved.publications,
            { component: "api", env },
          );
          const grants = config.connectors.map((connector) => connector.grant);
          expect(grants).toHaveLength(1);
          expect(grants[0]!.permissions.CONNECTOR_READ).toBe("integration.validate");
          const authorization = createCorporateProbeAuthorization({
            environment: environment as never,
            grants,
            authority: new TypeOrmCorporateConnectorAuthority(source, grants),
          });
          const paths: string[] = [];
          const observe = createCorporateProbeObserver({
            source,
            environment: environment as never,
            grants,
            factories: {
              jira: () => ({
                request: async ({ path }: { path: string }) => {
                  paths.push(path);
                  return {
                    json: async () =>
                      path.includes("mypermissions")
                        ? {
                            permissions: {
                              BROWSE_PROJECTS: { havePermission: true },
                              CREATE_ISSUES: { havePermission: true },
                            },
                          }
                        : { id: "20803", key: "RNDB2C" },
                  };
                },
              }),
            } as never,
          });
          const authorize = async (principalId: string, permission: string) => {
            const scope = { kind: "PROJECT" as const, workspaceId, projectId };
            const result = await source.transaction((manager) =>
              currentAuthority(manager, scope, principalId, permission),
            );
            return {
              actor: result.actor,
              basis: result.basis,
              classificationCeiling: result.classificationCeiling,
              scope,
              authentication: {
                contextRef: "verified:demo-test",
                verifiedAt: new Date().toISOString(),
              },
            };
          };
          const request = {
            workspaceId,
            projectId,
            authorize: (permission: string) =>
              authorize(localPersonaIds["integration-admin.alpha"], permission),
            session: async () => ({
              principalId: localPersonaIds["integration-admin.alpha"],
              binding: "demo-test-session",
            }),
          };
          const controller = new QaPackController(source, {} as never, "DURABLE_WORKER", {
            load: async () => {
              throw new Error("QA_PROJECT_JIRA_BINDING_NOT_CONFIGURED");
            },
          } as never);
          const requester = { headers: {}, method: "POST" };
          const guard = new QaSessionGuard({
            authenticate:
              async () =>
              async ({ permission }) =>
                authorize(localPersonaIds["requester.alpha"], permission),
          });
          await guard.canActivate({
            switchToHttp: () => ({ getRequest: () => requester }),
          } as never);
          const response = { setHeader: () => {}, status: () => response };
          const draft = await controller.createDraft(
            requester,
            workspaceId,
            projectId,
            {
              schemaVersion: 1,
              title: "Demo validation",
              requestKind: "feature-validation",
              requestedClassificationKey: "INTERNAL",
              blockers: [],
              dependencies: [],
            },
            response,
          );
          const confirm = () =>
            controller.confirmDraft(
              requester,
              workspaceId,
              projectId,
              draft.draftId,
              "demo-confirm",
              response,
            );
          await expect(confirm()).rejects.toMatchObject({
            response: { code: "QA_JIRA_VALIDATION_EVIDENCE_PENDING" },
          });
          const onboardingBefore = await source.query(
            "SELECT current_version FROM project_onboarding_headers WHERE workspace_id=$1 AND project_id=$2",
            [workspaceId, projectId],
          );
          const maintenanceInput = {
            source,
            env,
            scope: { workspaceId, projectIds: [projectId] },
            authorize: authorization,
            observe,
          };
          await Promise.all([
            createDevJiraMaintenance(maintenanceInput).run(),
            createDevJiraMaintenance(maintenanceInput).run(),
          ]);
          const initialEvidence = (await source.query(
            "SELECT semantic_body FROM capability_probe_results WHERE workspace_id=$1 AND project_id=$2 AND binding_ref->>'id'=$3 ORDER BY operation",
            [workspaceId, projectId, binding.integrationBindingRef.id],
          )) as { semantic_body: Parameters<typeof createSafeCapabilityProbe>[0] }[];
          expect(initialEvidence.map((row) => row.semantic_body.operation)).toEqual([
            "request.create",
            "request.read",
          ]);
          for (const { semantic_body: item } of initialEvidence)
            expect(Date.parse(item.validUntil) - Date.parse(item.observedAt)).toBe(900_000);
          expect(
            await source.query(
              "SELECT current_version FROM project_onboarding_headers WHERE workspace_id=$1 AND project_id=$2",
              [workspaceId, projectId],
            ),
          ).toEqual(onboardingBefore);
          await expect(confirm()).rejects.toMatchObject({
            response: { message: "QA_PROJECT_JIRA_BINDING_NOT_CONFIGURED" },
          });
          const previous = initialEvidence.find(
            (row) => row.semantic_body.operation === "request.create",
          )!.semantic_body;
          const observedAt = new Date(Date.now() + 100);
          await new ProjectBindingRepository(source).appendCapabilityProbe(
            createSafeCapabilityProbe({
              ...previous,
              probeId: randomUUID(),
              observedAt: observedAt.toISOString(),
              validUntil: new Date(observedAt.getTime() + 50).toISOString(),
            }),
          );
          await new Promise((resolve) => {
            setTimeout(resolve, 250);
          });
          await expect(
            assertDevJiraEvidenceExists(source, { workspaceId, projectId }, env),
          ).rejects.toMatchObject({ status: 409 });
          await source.query(
            `INSERT INTO integration_validation_reports(id,workspace_id,project_id,subject_kind,subject_id,subject_version,outcome,content_hash,report,created_at)
             VALUES($1,$2,$3,'BINDING',$4,$5,'INVALID',$6,$7,clock_timestamp())`,
            [
              randomUUID(),
              workspaceId,
              projectId,
              binding.integrationBindingRef.id,
              binding.integrationBindingRef.version,
              binding.integrationBindingRef.contentHash,
              { status: "INVALID" },
            ],
          );
          const log = vi.spyOn(console, "log").mockImplementation(() => {});
          await createDevJiraMaintenance(maintenanceInput).run();
          expect(log).toHaveBeenCalledWith("DEV_JIRA_MAINTENANCE code=REPORT_INVALID");
          expect(
            await source.query(
              "SELECT count(*)::int AS count FROM capability_probe_results WHERE workspace_id=$1 AND project_id=$2",
              [workspaceId, projectId],
            ),
          ).toEqual([{ count: 3 }]);
          log.mockRestore();
          paths.length = 0;
          const result = await new DurableValidationHttpApplication(source).validate(
            request,
            binding.integrationBindingRef.id,
            {
              bindingVersion: binding.integrationBindingRef.version,
              bindingContentHash: binding.integrationBindingRef.contentHash,
              probeKeys: ["jira-qa-request-authority", "jira-source-context"],
            },
            "demo-validate",
            1,
          );
          expect(result.outcome).toBe("VALID");
          const worker = createRequestedCapabilityProbeWorker(source, {
            deadlineMs: 5000,
            validForMs: 120_000,
            deploymentScope: { workspaceId, projectIds: [projectId] },
            authorize: authorization,
            observe,
          });
          expect(await worker.run()).toEqual({ completed: 1, rejected: 0, probes: 2 });
          const evidence = (await source.query(
            "SELECT operation,semantic_body FROM capability_probe_results WHERE workspace_id=$1 AND project_id=$2 AND binding_ref->>'id'=$3 AND validation_report_ref->>'id'=$4 ORDER BY operation",
            [
              workspaceId,
              projectId,
              binding.integrationBindingRef.id,
              result.validationReportRef.id,
            ],
          )) as { operation: string; semantic_body: { status: string } }[];
          expect(evidence.map((row) => [row.operation, row.semantic_body.status])).toEqual([
            ["request.create", "AVAILABLE"],
            ["request.read", "AVAILABLE"],
          ]);
          const permissionQueries = paths.filter((path) => path.includes("mypermissions"));
          expect(permissionQueries).toHaveLength(2);
          expect(
            permissionQueries.some(
              (path) =>
                new URL(path, "https://jira.invalid").searchParams.get("permissions") ===
                "BROWSE_PROJECTS,CREATE_ISSUES",
            ),
          ).toBe(true);
          expect(
            permissionQueries.some(
              (path) =>
                new URL(path, "https://jira.invalid").searchParams.get("permissions") ===
                "BROWSE_PROJECTS",
            ),
          ).toBe(true);
          await expect(confirm()).rejects.toMatchObject({
            response: { message: "QA_PROJECT_JIRA_BINDING_NOT_CONFIGURED" },
          });
        } finally {
          await fixture.close();
        }
      },
      120_000,
    );
  },
);
