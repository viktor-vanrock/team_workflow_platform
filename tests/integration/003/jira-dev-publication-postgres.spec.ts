import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { designContractRegistry } from "../../../packages/platform-contracts/src/index.ts";
import {
  CapabilityRegistry,
  ConnectionMappingLifecycle,
  defaultClassificationCatalog,
  ProfileLifecycle,
} from "../../../packages/platform-core/src/index.ts";
import {
  createPlatformDataSource,
  TypeOrmIntegrationConfigurationRepository,
} from "../../../packages/platform-persistence-typeorm/src/index.ts";
import {
  DeterministicClock,
  DeterministicIdGenerator,
  type RunningPostgres,
  startPostgres,
  workspaceContext,
} from "../../../packages/platform-testkit/src/index.ts";
import { prepareQaWorkspace } from "../../../packages/runtime-composition/src/bootstrap/qa-workspace.ts";
import { publishQaJiraDevMappingAndProfile } from "../../../packages/runtime-composition/src/jira/qa-jira-dev-mapping.ts";
import {
  qaJiraLocalEntities,
  qaJiraLocalMigrations,
} from "../../../packages/runtime-composition/src/qa/composition.ts";

describe("dev Jira mapping/profile lifecycle on PostgreSQL", () => {
  let postgres: RunningPostgres;
  let source: ReturnType<typeof createPlatformDataSource>;
  beforeAll(async () => {
    postgres = await startPostgres();
    source = createPlatformDataSource({
      url: postgres.url,
      entities: qaJiraLocalEntities,
      migrations: qaJiraLocalMigrations,
    });
    await source.initialize();
    await source.runMigrations({ transaction: "all" });
  }, 120_000);
  afterAll(async () => {
    if (source?.isInitialized) await source.destroy();
    await postgres?.stop();
  });

  it("validates, hashes and publishes the actual dev mapping and profile", async () => {
    const workspaceId = await prepareQaWorkspace(source);
    const context = workspaceContext({
      scope: { kind: "WORKSPACE", workspaceId },
      authorizationBasis: {
        kind: "WORKSPACE",
        policyVersion: "policy@1",
        membershipRef: { id: "membership", version: 1 },
        roleAssignmentRefs: [],
        entitlementRefs: [],
        skillContext: "NOT_APPLICABLE",
      },
    });
    const repository = new TypeOrmIntegrationConfigurationRepository(source);
    const clock = new DeterministicClock();
    const ids = new DeterministicIdGenerator("10000000-0000-4000-8000");
    const mappingLifecycle = new ConnectionMappingLifecycle(
      repository,
      designContractRegistry,
      defaultClassificationCatalog,
      clock,
      ids,
    );
    const registry = new CapabilityRegistry();
    const connectorRef = { key: "jira.operational-authority", version: "1.0.0" };
    registry.registerContract({
      key: "operational-work-item",
      version: "1.0.0",
      operations: [
        {
          key: "request.create",
          effect: "WRITE",
          idempotencyStrategies: ["RECONCILIATION"],
          confirmationModes: ["READ_BACK"],
        },
        {
          key: "request.read",
          effect: "READ",
          idempotencyStrategies: ["RECONCILIATION"],
          confirmationModes: ["READ_BACK"],
        },
      ],
    });
    registry.registerImplementation({
      connectorRef,
      capabilityKey: "operational-work-item",
      exactContractVersion: "1.0.0",
      operations: [
        {
          key: "request.create",
          idempotencyStrategies: ["RECONCILIATION"],
          confirmationModes: ["READ_BACK"],
        },
        {
          key: "request.read",
          idempotencyStrategies: ["RECONCILIATION"],
          confirmationModes: ["READ_BACK"],
        },
      ],
    });
    const profileLifecycle = new ProfileLifecycle(
      repository,
      registry,
      defaultClassificationCatalog,
      clock,
      ids,
    );
    const connection = await mappingLifecycle.createConnection(context, {
      key: "jira-demo",
      connectorRef,
      environmentClass: "NON_PROD",
      endpoint: "https://tasks.sberdevices.ru",
      serviceIdentitySecretRef: "secretref://demo/jira",
      quarantineClassificationKey: "RESTRICTED",
      dataClassificationKey: "INTERNAL",
    });
    const checked = await mappingLifecycle.validateConnection(context, connection.id, 1, 1);
    const published = await mappingLifecycle.publishConnection(
      context,
      connection.id,
      1,
      checked.revision.resourceVersion,
    );
    const schema = (id: string) => ({
      id,
      version: id.endsWith(":v2") ? 2 : 1,
      digest: designContractRegistry.digest(id),
    });
    const hash = `sha256:${"a".repeat(64)}` as const;
    const ref = { id: "demo", version: 1, contentHash: hash };
    const result = await publishQaJiraDevMappingAndProfile({
      context,
      mappingLifecycle,
      profileLifecycle,
      environment: { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" },
      authorityScopeKey: "qa.demo",
      mapping: {
        key: "jira-demo-mapping",
        connectorRef,
        dataClassificationKey: "INTERNAL",
        mapping: {
          schemaRef: schema("urn:awp:schemas:jira:mapping:v1"),
          value: {
            schemaVersion: 1,
            inputSchemaRef: schema("urn:awp:schemas:jira:mapping:v1"),
            outputFieldAllowlist: ["summary"],
            limits: { maxDepth: 4, maxNodes: 32, maxOutputBytes: 2048 },
            expression: { op: "literal", value: {} },
            lookupTables: {},
          },
        },
      },
      profile: {
        key: "jira-demo-profile",
        connectorRef,
        connectionRef: { id: published.id, version: 1 },
        dataClassificationKey: "INTERNAL",
        capabilityConfigurations: [
          {
            capabilityKey: "operational-work-item",
            exactContractVersion: "1.0.0",
            operations: [
              {
                operation: "request.create",
                effect: "WRITE",
                idempotencyStrategy: "RECONCILIATION",
                confirmationMode: "READ_BACK",
              },
              {
                operation: "request.read",
                effect: "READ",
                idempotencyStrategy: "RECONCILIATION",
                confirmationMode: "READ_BACK",
              },
            ],
            environmentScopes: ["NON_PROD"],
            allowedDataClassifications: ["INTERNAL"],
            externalScope: {
              schemaRef: schema("urn:awp:schemas:operational-work-item:external-scope:v1"),
              value: {
                authorityScopeKey: "qa.demo",
                environmentScope: "NON_PROD",
                allowedEntityKinds: ["REQUEST"],
              },
            },
          },
        ],
        profileConfiguration: {
          schemaRef: schema("urn:awp:schemas:jira:qa-request-profile:v2"),
          value: {
            schemaVersion: 1,
            logicalRole: "QA_REQUEST_AUTHORITY",
            createJqlScope: { templateKey: "demo", contentHash: hash },
            importJqlScope: { templateKey: "demo", contentHash: hash },
            priorityMappings: [],
            transitionInputSchemaRef: ref,
            sourceLinkPolicy: {
              requiredWhenSourcePresent: true,
              auxiliaryLogicalRole: "SOURCE_CONTEXT",
              crossAuthorityStrategy: "NATIVE_SAME_AUTHORITY",
              jiraLinkTypeId: "1",
              direction: "OUTWARD",
              remoteGlobalIdPrefix: "awp:demo:",
            },
            webhook: {
              registrationKind: "ADMIN_STATIC",
              verificationMode: "HMAC",
              deliveryIdentityMode: "CHANGELOG_TUPLE",
              retryHorizonSeconds: 60,
              dedupeHorizonSeconds: 60,
            },
            reconciliation: {
              freshnessTargetSeconds: 30,
              webhookGraceSeconds: 0,
              pollIntervalSeconds: 30,
              fullSweepIntervalSeconds: 300,
              overlapSeconds: 1,
              pageSize: 10,
              maxConcurrency: 1,
            },
            rateBudget: {
              windowSeconds: 60,
              maxRequests: 100,
              burst: 10,
              maxInFlight: 1,
              maxRetryAfterSeconds: 60,
            },
            concurrency: {
              mode: "COMPARE_AND_VERIFY",
              safetyEvidenceRef: ref,
              riskAcceptanceRef: ref,
            },
          },
        },
      },
    });
    expect(result.mapping.state).toBe("PUBLISHED");
    expect(result.profile.state).toBe("PUBLISHED");
    expect(result.profile.version).toBe(1);
    expect(
      result.profile.capabilityConfigurations[0]!.operations.map(
        (operation) => operation.operation,
      ),
    ).toEqual(["request.create", "request.read"]);
    expect(result.profile.profileConfiguration?.schemaRef).toMatchObject({
      id: "urn:awp:schemas:jira:qa-request-profile:v2",
      version: 2,
    });
    expect(result.profile.mappingRef).toMatchObject({
      id: result.mapping.id,
      version: 1,
      contentHash: result.mapping.contentHash,
    });
    expect((await repository.profile(workspaceId, result.profile.id, 1))?.contentHash).toBe(
      result.profile.contentHash,
    );
  }, 30_000);
});
