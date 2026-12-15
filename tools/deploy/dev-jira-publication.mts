import { randomUUID } from "node:crypto";

import type { DataSource } from "typeorm";

import { designContractRegistry } from "../../packages/platform-contracts/src/index.ts";
import { integrationConfigurationHash } from "../../packages/runtime-composition/src/onboarding/configuration-hash.ts";
import { devBootstrapProjectId, devBootstrapWorkspaceId } from "./dev-bootstrap-policies.mts";
import {
  devJiraConfigurationIds,
  devJiraConnection,
  devJiraMapping,
  devJiraProfile,
} from "./dev-jira-configuration.mts";

const descriptors = [
  { kind: "CONNECTION", table: "connection", key: "connection" },
  { kind: "MAPPING", table: "connector_mapping", key: "mapping" },
  { kind: "PROFILE", table: "connector_profile", key: "profile" },
] as const;

export async function publishDevJiraConfiguration(source: DataSource, env: NodeJS.ProcessEnv) {
  if (
    env.AWP_ENVIRONMENT !== "NON_PROD" ||
    env.AWP_SUPERADMIN_ENVIRONMENT !== "dev" ||
    env.AWP_QA_WITHOUT_PROVIDERS_DEV !== "true"
  )
    throw new Error("DEV_JIRA_PUBLICATION_ENVIRONMENT_DENIED");
  if (!devJiraPublicationReady()) throw new Error("DEV_JIRA_PUBLICATION_NOT_READY");
  return await source.transaction("SERIALIZABLE", async (manager) => {
    await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `dev-jira-publication:${devBootstrapWorkspaceId}`,
    ]);
    const identities = (await manager.query(
      "SELECT id,kind FROM identities WHERE issuer='urn:awp:bootstrap' AND subject='dev-runtime-configuration' FOR SHARE",
    )) as { id: string; kind: string }[];
    if (identities.length !== 1 || identities[0]!.kind !== "SERVICE")
      throw new Error("DEV_JIRA_PUBLICATION_IDENTITY_REQUIRED");
    const actor = identities[0]!.id;
    const projects = (await manager.query(
      "SELECT id FROM projects WHERE workspace_id=$1 AND id=$2 AND state='ACTIVE'",
      [devBootstrapWorkspaceId, devBootstrapProjectId],
    )) as unknown[];
    if (projects.length !== 1) throw new Error("DEV_JIRA_PUBLICATION_PROJECT_REQUIRED");
    const connection = devJiraConnection();
    const mapping = devJiraMapping();
    designContractRegistry.validate(connection.connectorConfiguration!);
    designContractRegistry.validate(mapping.mapping);
    const mappingRef = {
      id: devJiraConfigurationIds.mapping,
      version: 1,
      contentHash: integrationConfigurationHash("connector_mapping", {
        ...mapping,
        revisionId: "deterministic",
      }) as `sha256:${string}`,
    };
    const profile = devJiraProfile(mappingRef);
    designContractRegistry.validate(profile.profileConfiguration!);
    for (const capability of profile.capabilityConfigurations)
      designContractRegistry.validate(capability.externalScope);
    const documents = { connection, mapping, profile };
    const refs = {} as Record<
      (typeof descriptors)[number]["key"],
      { id: string; version: 1; contentHash: string }
    >;
    for (const descriptor of descriptors) {
      const id = devJiraConfigurationIds[descriptor.key];
      const revisionId = randomUUID();
      const semantic = documents[descriptor.key];
      const contentHash = integrationConfigurationHash(descriptor.table, {
        ...semantic,
        revisionId,
      });
      const rows = (await manager.query(
        `SELECT h.id,h.key,h.current_published_version,r.id AS revision_id,r.status,r.content,r.content_hash FROM ${descriptor.table}_headers h LEFT JOIN ${descriptor.table}_revisions r ON r.workspace_id=h.workspace_id AND r.header_id=h.id AND r.version=1 WHERE h.workspace_id=$1 AND (h.id=$2 OR h.key=$3) FOR UPDATE OF h`,
        [devBootstrapWorkspaceId, id, semantic.key],
      )) as {
        id: string;
        key: string;
        current_published_version: number;
        revision_id: string;
        status: string;
        content: Record<string, unknown>;
        content_hash: string;
      }[];
      if (rows.length) {
        const current = rows[0]!;
        if (
          rows.length !== 1 ||
          current.id !== id ||
          current.key !== semantic.key ||
          current.current_published_version !== 1 ||
          current.status !== "PUBLISHED" ||
          current.content_hash !== contentHash ||
          current.content.createdBy !== actor ||
          integrationConfigurationHash(descriptor.table, current.content) !== contentHash
        )
          throw new Error("DEV_JIRA_PUBLICATION_CONFLICT");
        const reports = (await manager.query(
          "SELECT 1 FROM integration_validation_reports WHERE workspace_id=$1 AND project_id IS NULL AND subject_kind=$2 AND subject_id=$3 AND subject_version=1 AND outcome='VALID' AND content_hash=$4",
          [devBootstrapWorkspaceId, descriptor.kind, id, contentHash],
        )) as unknown[];
        if (!reports.length) throw new Error("DEV_JIRA_PUBLICATION_CONFLICT");
      } else {
        const content = {
          ...semantic,
          id,
          revisionId,
          workspaceId: devBootstrapWorkspaceId,
          version: 1,
          createdAt: new Date().toISOString(),
          createdBy: actor,
          authorizationBasis: {
            kind: "WORKSPACE",
            policyVersion: "DEV_BOOTSTRAP",
            membershipRef: { id: actor, version: 1 },
            roleAssignmentRefs: [],
            entitlementRefs: [],
            skillContext: "NOT_APPLICABLE",
          },
        };
        await manager.query(
          `INSERT INTO ${descriptor.table}_headers(id,workspace_id,key,current_published_version,row_version) VALUES($1,$2,$3,1,1)`,
          [id, devBootstrapWorkspaceId, semantic.key],
        );
        await manager.query(
          `INSERT INTO ${descriptor.table}_revisions(id,workspace_id,header_id,version,status,content,content_hash,created_at) VALUES($1,$2,$3,1,'PUBLISHED',$4,$5,clock_timestamp())`,
          [revisionId, devBootstrapWorkspaceId, id, JSON.stringify(content), contentHash],
        );
        await manager.query(
          "INSERT INTO integration_validation_reports(id,workspace_id,project_id,subject_kind,subject_id,subject_version,outcome,content_hash,report,created_at) VALUES($1,$2,NULL,$3,$4,1,'VALID',$5,$6,clock_timestamp())",
          [
            randomUUID(),
            devBootstrapWorkspaceId,
            descriptor.kind,
            id,
            contentHash,
            JSON.stringify({
              checks: [{ key: "dev-bootstrap-fixed-schema", outcome: "PASS" }],
              actor: { kind: "SERVICE", principalId: actor },
            }),
          ],
        );
        const correlation = randomUUID();
        await manager.query(
          "INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes) VALUES($1,$2,$3,clock_timestamp(),$4,'jira-configuration.bootstrap','SUCCEEDED','DEV_BOOTSTRAP',$5,$5,NULL,'INTERNAL',$6)",
          [
            randomUUID(),
            devBootstrapWorkspaceId,
            devBootstrapProjectId,
            { kind: "SERVICE", principalId: actor, serviceKey: "dev-runtime-bootstrap" },
            correlation,
            { kind: descriptor.kind, id, version: 1, contentHash },
          ],
        );
      }
      refs[descriptor.key] = { id, version: 1, contentHash };
    }
    return refs;
  });
}

function devJiraPublicationReady(): boolean {
  return false;
}
