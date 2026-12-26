import { designContractRegistry } from "../../packages/platform-contracts/src/index.ts";
import type {
  ConnectionContent,
  MappingContent,
  ProfileContent,
} from "../../packages/platform-core/src/index.ts";
import {
  buildQaJiraDevMapping,
  buildQaJiraDevProfile,
} from "../../packages/runtime-composition/src/jira/qa-jira-dev-mapping.ts";

export const devJiraConfigurationIds = Object.freeze({
  connection: "0f8d6676-95bd-4fc2-bda8-bf6d9f149101",
  mapping: "0f8d6676-95bd-4fc2-bda8-bf6d9f149102",
  profile: "0f8d6676-95bd-4fc2-bda8-bf6d9f149103",
});

export const devMmJiraCreateConfigurationIds = Object.freeze({
  mapping: "0f8d6676-95bd-4fc2-bda8-bf6d9f149105",
  profile: "0f8d6676-95bd-4fc2-bda8-bf6d9f149106",
  binding: "0f8d6676-95bd-4fc2-bda8-bf6d9f149107",
});

const connectorRef = { key: "jira.operational-authority", version: "1.0.0" };
const schema = (id: string) => ({ id, version: id.endsWith(":v2") ? 2 : 1, digest: designContractRegistry.digest(id) });
const secretRef = "secretref://dev/jira";

export function devJiraConnection(): ConnectionContent {
  return {
    key: "dev-jira-connection",
    connectorRef,
    environmentClass: "NON_PROD",
    endpoint: "https://tasks.sberdevices.ru",
    serviceIdentitySecretRef: secretRef,
    quarantineClassificationKey: "RESTRICTED",
    dataClassificationKey: "INTERNAL",
    connectorConfiguration: {
      schemaRef: schema("urn:awp:schemas:jira:connection-config:v1"),
      value: {
        schemaVersion: 1,
        configurationStage: "BOOTSTRAP",
        adapterFamily: "jira-dc-10-v2",
        adapterContractVersion: "1.0.0",
        edition: "DATA_CENTER",
        exactBuild: "10.3.27",
        apiFlavor: "DC_REST_V2",
        baseUrl: "https://tasks.sberdevices.ru",
        contextPath: "/",
        environment: "NON_PROD",
        tenantKey: "rndb2c",
        auth: {
          kind: "DC_TECHNICAL_ACCOUNT_PAT",
          credentialOwner: "tuz_rndml_awp",
          rotationPolicyRef: { id: "dev-vault", version: 1 },
        },
        serviceIdentitySecretRef: secretRef,
        quarantineClassificationKey: "RESTRICTED",
      },
    },
  };
}

export function devJiraMapping(): MappingContent {
  return buildQaJiraDevMapping(
    {
      key: "dev-jira-mapping",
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
    "qa.demo",
  );
}

export function devMmJiraCreateMapping(): MappingContent {
  const mapping = devJiraMapping();
  const value = mapping.mapping.value as Record<string, unknown>;
  const fixedFields = value.requestCreateFixedFields as Record<string, unknown>;
  const allowlist = value.outputFieldAllowlist as string[];
  return {
    ...mapping,
    key: "dev-mm-jira-create-mapping",
    mapping: {
      ...mapping.mapping,
      value: {
        ...value,
        outputFieldAllowlist: [...new Set([...allowlist, "priority", "assignee"])],
        requestCreateFixedFields: { ...fixedFields, labels: ["awp"] },
      } as MappingContent["mapping"]["value"],
    },
  };
}

export type DevJiraPublishedRef = Readonly<{
  id: string;
  version: number;
  contentHash: `sha256:${string}`;
}>;
export type DevJiraProfileReferences = Readonly<{
  mapping: DevJiraPublishedRef;
  jql: DevJiraPublishedRef;
  transitionInput: DevJiraPublishedRef;
  safetyEvidence: DevJiraPublishedRef;
  riskAcceptance: DevJiraPublishedRef;
}>;

export function devJiraProfile(refs: DevJiraProfileReferences): ProfileContent {
  return buildQaJiraDevProfile(
    {
      key: "dev-jira-profile",
      connectorRef,
      connectionRef: { id: devJiraConfigurationIds.connection, version: 1 },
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
          createJqlScope: { templateKey: refs.jql.id, contentHash: refs.jql.contentHash },
          importJqlScope: { templateKey: refs.jql.id, contentHash: refs.jql.contentHash },
          priorityMappings: [],
          transitionInputSchemaRef: refs.transitionInput,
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
            safetyEvidenceRef: refs.safetyEvidence,
            riskAcceptanceRef: refs.riskAcceptance,
          },
        },
      },
    },
    refs.mapping,
  );
}

export function devMmJiraCreateProfile(refs: DevJiraProfileReferences): ProfileContent {
  return { ...devJiraProfile(refs), key: "dev-mm-jira-create-profile" };
}
