import { randomUUID } from "node:crypto";

import type { DataSource } from "typeorm";

import { designContractRegistry } from "../../packages/platform-contracts/src/index.ts";
import { pilotContentHash } from "../../packages/platform-core/src/index.ts";
import { RuntimeConfigurationRepository } from "../../packages/platform-persistence-typeorm/src/index.ts";
import { integrationConfigurationHash } from "../../packages/runtime-composition/src/onboarding/configuration-hash.ts";
import { devBootstrapProjectId, devBootstrapWorkspaceId } from "./dev-bootstrap-policies.mts";
import {
  devJiraConfigurationIds,
  devJiraConnection,
  devJiraMapping,
  devJiraProfile,
  type DevJiraPublishedRef,
  devMmJiraCreateConfigurationIds,
  devMmJiraCreateMapping,
  devMmJiraCreateProfile,
} from "./dev-jira-configuration.mts";

const descriptors = [
  { kind: "CONNECTION", table: "connection", key: "connection" },
  { kind: "MAPPING", table: "connector_mapping", key: "mapping" },
  { kind: "PROFILE", table: "connector_profile", key: "profile" },
] as const;

const mattermostCreateDescriptors = [
  { kind: "MAPPING", table: "connector_mapping", key: "mmCreateMapping" },
  { kind: "PROFILE", table: "connector_profile", key: "mmCreateProfile" },
] as const;

const artifacts = {
  jql: {
    id: "qa-jira-demo-jql",
    document: {
      schemaVersion: 1,
      demo: true,
      kind: "JQL_TEMPLATE",
      project: "RNDB2C",
      template: 'project = "RNDB2C" AND labels = "awp-p-{projectId}" AND labels = "awp-{draftId}"',
    },
  },
  transitionInput: {
    id: "qa-jira-demo-transition-input",
    document: {
      schemaVersion: 1,
      demo: true,
      kind: "TRANSITION_INPUT_SCHEMA",
      schema: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  safetyEvidence: {
    id: "qa-jira-demo-safety",
    document: {
      schemaVersion: 1,
      demo: true,
      kind: "SAFETY_EVIDENCE",
      scope: "CREATE_ONLY",
      assertion: "Transition and other mutation operations are disabled for this demo profile.",
    },
  },
  riskAcceptance: {
    id: "qa-jira-demo-risk",
    document: {
      schemaVersion: 1,
      demo: true,
      kind: "RISK_ACCEPTANCE",
      scope: "CREATE_ONLY",
      acceptance: "SERVICE bootstrap acceptance for demo only; no human acceptance is implied.",
    },
  },
} as const;

export async function publishDevJiraConfiguration(source: DataSource, env: NodeJS.ProcessEnv,
  options: Readonly<{ includeMattermostCreate?: boolean }> = {}) {
  if (env.AWP_ENVIRONMENT !== "NON_PROD" || env.AWP_SUPERADMIN_ENVIRONMENT !== "dev")
    throw new Error("DEV_JIRA_PUBLICATION_ENVIRONMENT_DENIED");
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
    const network = (await manager.query(
      "SELECT r.semantic_body FROM runtime_configuration_headers h JOIN runtime_configuration_revisions r ON r.workspace_id=h.workspace_id AND r.configuration_id=h.configuration_id AND r.version=h.current_version AND r.content_hash=h.current_hash WHERE h.workspace_id=$1 AND h.configuration_id='qa-jira-network' AND h.kind='NETWORK_POLICY' AND h.state='PUBLISHED' AND r.valid_until>clock_timestamp() FOR SHARE OF h",
      [devBootstrapWorkspaceId],
    )) as { semantic_body: { publishedBy: string; validUntil: string; projectIds: string[] } }[];
    if (
      network.length !== 1 ||
      network[0]!.semantic_body.publishedBy !== actor ||
      network[0]!.semantic_body.projectIds.length !== 1 ||
      network[0]!.semantic_body.projectIds[0] !== devBootstrapProjectId
    )
      throw new Error("DEV_JIRA_PUBLICATION_NETWORK_REQUIRED");
    const validUntil = network[0]!.semantic_body.validUntil;
    const repository = new RuntimeConfigurationRepository();
    const artifactRefs = {} as Record<keyof typeof artifacts, DevJiraPublishedRef>;
    for (const [key, artifact] of Object.entries(artifacts) as [
      keyof typeof artifacts,
      (typeof artifacts)[keyof typeof artifacts],
    ][]) {
      const ref: DevJiraPublishedRef = {
        id: artifact.id,
        version: 1,
        contentHash: pilotContentHash(artifact.document) as `sha256:${string}`,
      };
      const heads = (await manager.query(
        "SELECT current_version,current_hash,state,kind FROM runtime_configuration_headers WHERE workspace_id=$1 AND configuration_id=$2 FOR UPDATE",
        [devBootstrapWorkspaceId, ref.id],
      )) as { current_version: number; current_hash: string; state: string; kind: string }[];
      if (heads.length) {
        const head = heads[0]!;
        if (
          heads.length !== 1 ||
          head.current_version !== 1 ||
          head.current_hash !== ref.contentHash ||
          head.state !== "PUBLISHED" ||
          head.kind !== "INPUT_PACKAGE"
        )
          throw new Error("DEV_JIRA_PUBLICATION_CONFLICT");
        const current = await repository.current(
          manager,
          { workspaceId: devBootstrapWorkspaceId, projectId: devBootstrapProjectId },
          ref,
          "INPUT_PACKAGE",
        );
        if (
          current.publishedBy !== actor ||
          current.validUntil !== validUntil ||
          current.projectIds.length !== 1 ||
          current.projectIds[0] !== devBootstrapProjectId ||
          pilotContentHash(current.document) !== ref.contentHash
        )
          throw new Error("DEV_JIRA_PUBLICATION_CONFLICT");
      } else {
        const correlation = randomUUID();
        await repository.publish(
          manager,
          {
            schemaVersion: 1,
            workspaceId: devBootstrapWorkspaceId,
            projectIds: [devBootstrapProjectId],
            kind: "INPUT_PACKAGE",
            ref,
            document: artifact.document,
            publishedBy: actor,
            publishedAt: new Date().toISOString(),
            validUntil,
            correlationId: correlation,
          },
          0,
        );
        await manager.query(
          "INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes) VALUES($1,$2,$3,clock_timestamp(),$4,'jira-demo-artifact.bootstrap','SUCCEEDED','DEV_BOOTSTRAP',$5,$5,NULL,'INTERNAL',$6)",
          [
            randomUUID(),
            devBootstrapWorkspaceId,
            devBootstrapProjectId,
            { kind: "SERVICE", principalId: actor, serviceKey: "dev-runtime-bootstrap" },
            correlation,
            { demo: true, artifact: key, ref },
          ],
        );
      }
      artifactRefs[key] = ref;
    }
    const refs = {} as Record<(typeof descriptors)[number]["key"], DevJiraPublishedRef> &
      Partial<Record<(typeof mattermostCreateDescriptors)[number]["key"], DevJiraPublishedRef>>;
    const selected = options.includeMattermostCreate ? [...descriptors, ...mattermostCreateDescriptors] : descriptors;
    for (const descriptor of selected) {
      const id = descriptor.key === "mmCreateMapping" ? devMmJiraCreateConfigurationIds.mapping
        : descriptor.key === "mmCreateProfile" ? devMmJiraCreateConfigurationIds.profile
        : devJiraConfigurationIds[descriptor.key];
      const revisionId = randomUUID();
      const semantic =
        descriptor.key === "connection"
          ? connection
          : descriptor.key === "mapping"
            ? mapping
            : descriptor.key === "mmCreateMapping"
              ? devMmJiraCreateMapping()
              : descriptor.key === "mmCreateProfile"
                ? devMmJiraCreateProfile({ ...artifactRefs, mapping: refs.mmCreateMapping! })
                : devJiraProfile({ ...artifactRefs, mapping: refs.mapping });
      if (descriptor.key === "mmCreateMapping") designContractRegistry.validate((semantic as typeof mapping).mapping);
      if (descriptor.key === "profile" || descriptor.key === "mmCreateProfile") {
        if (!devJiraPublicationReady(env, { ...artifactRefs, mapping: refs.mapping }))
          throw new Error("DEV_JIRA_PUBLICATION_NOT_READY");
        const profile = semantic as ReturnType<typeof devJiraProfile>;
        designContractRegistry.validate(profile.profileConfiguration!);
        for (const capability of profile.capabilityConfigurations)
          designContractRegistry.validate(capability.externalScope);
      }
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
          current.content.id !== id ||
          current.content.revisionId !== current.revision_id ||
          current.content.workspaceId !== devBootstrapWorkspaceId ||
          current.content.version !== 1 ||
          !current.content.authorizationBasis ||
          pilotContentHash(current.content.authorizationBasis as never) !==
            pilotContentHash({
              kind: "WORKSPACE",
              policyVersion: "DEV_BOOTSTRAP",
              membershipRef: { id: actor, version: 1 },
              roleAssignmentRefs: [],
              entitlementRefs: [],
              skillContext: "NOT_APPLICABLE",
            }) ||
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
      refs[descriptor.key] = { id, version: 1, contentHash: contentHash as `sha256:${string}` };
    }
    return refs;
  });
}

export function devJiraPublicationReady(
  env: NodeJS.ProcessEnv,
  refs: Record<string, DevJiraPublishedRef>,
): boolean {
  if (env.AWP_ENVIRONMENT !== "NON_PROD" || env.AWP_SUPERADMIN_ENVIRONMENT !== "dev") return false;
  for (const [key, artifact] of Object.entries(artifacts)) {
    const ref = refs[key];
    if (
      !ref ||
      ref.id !== artifact.id ||
      ref.version !== 1 ||
      ref.contentHash !== pilotContentHash(artifact.document)
    )
      return false;
  }
  const mapping = refs.mapping;
  return (
    !!mapping &&
    mapping.id === devJiraConfigurationIds.mapping &&
    mapping.version === 1 &&
    mapping.contentHash ===
      integrationConfigurationHash("connector_mapping", {
        ...devJiraMapping(),
        revisionId: "deterministic",
      })
  );
}
