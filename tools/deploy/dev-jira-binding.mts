import { randomUUID } from "node:crypto";

import type { DataSource } from "typeorm";

import { pilotContentHash } from "../../packages/platform-core/src/index.ts";
import { RuntimeConfigurationRepository } from "../../packages/platform-persistence-typeorm/src/index.ts";
import { readDevMmCreateTarget } from "../../packages/runtime-composition/src/jira/dev-mm-create-target.ts";
import { integrationConfigurationHash } from "../../packages/runtime-composition/src/onboarding/configuration-hash.ts";
import { devBootstrapProjectId, devBootstrapWorkspaceId } from "./dev-bootstrap-policies.mts";
import { devJiraConfigurationIds, type DevJiraPublishedRef, devMmJiraCreateConfigurationIds } from "./dev-jira-configuration.mts";

const bindingId = "0f8d6676-95bd-4fc2-bda8-bf6d9f149104";
const bindingKey = "dev-jira-project-binding";
type Refs = Readonly<{
  connection: DevJiraPublishedRef;
  mapping: DevJiraPublishedRef;
  profile: DevJiraPublishedRef;
}>;

/** Publish only the fixed demo project's exact integration and runtime bindings. */
export async function publishDevJiraProjectBinding(
  source: DataSource,
  env: NodeJS.ProcessEnv,
  refs: Refs,
  options: Readonly<{ kind?: "QA" | "MATTERMOST_CREATE" }> = {},
) {
  if (env.AWP_ENVIRONMENT !== "NON_PROD" || env.AWP_SUPERADMIN_ENVIRONMENT !== "dev")
    throw new Error("DEV_JIRA_BINDING_ENVIRONMENT_DENIED");
  if (options.kind !== undefined && options.kind !== "QA" && options.kind !== "MATTERMOST_CREATE")
    throw new Error("DEV_JIRA_BINDING_REFERENCE_CONFLICT");
  const mattermostCreate = options.kind === "MATTERMOST_CREATE";
  const expected = mattermostCreate ? devMmJiraCreateConfigurationIds : devJiraConfigurationIds;
  const selectedBindingId = mattermostCreate ? devMmJiraCreateConfigurationIds.binding : bindingId;
  const selectedBindingKey = mattermostCreate ? "dev-mm-jira-create-project-binding" : bindingKey;
  if (
    refs.connection.id !== devJiraConfigurationIds.connection ||
    refs.mapping.id !== expected.mapping ||
    refs.profile.id !== expected.profile ||
    [refs.connection, refs.mapping, refs.profile].some((ref) => ref.version !== 1)
  )
    throw new Error("DEV_JIRA_BINDING_REFERENCE_CONFLICT");
  return source.transaction("SERIALIZABLE", async (manager) => {
    await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `dev-jira-binding:${devBootstrapWorkspaceId}:${devBootstrapProjectId}`,
    ]);
    const actors = (await manager.query(
      "SELECT id,kind FROM identities WHERE issuer='urn:awp:bootstrap' AND subject='dev-runtime-configuration' FOR SHARE",
    )) as { id: string; kind: string }[];
    if (actors.length !== 1 || actors[0]!.kind !== "SERVICE")
      throw new Error("DEV_JIRA_BINDING_IDENTITY_REQUIRED");
    const actor = actors[0]!.id;
    const project = await manager.query(
      "SELECT id FROM projects WHERE workspace_id=$1 AND id=$2 AND state='ACTIVE'",
      [devBootstrapWorkspaceId, devBootstrapProjectId],
    );
    if (project.length !== 1) throw new Error("DEV_JIRA_BINDING_PROJECT_REQUIRED");
    const current = async (
      table: "connection" | "connector_profile" | "connector_mapping",
      ref: DevJiraPublishedRef,
    ) => {
      const rows = (await manager.query(
        `SELECT r.content FROM ${table}_headers h JOIN ${table}_revisions r ON r.workspace_id=h.workspace_id AND r.header_id=h.id AND r.version=h.current_published_version WHERE h.workspace_id=$1 AND h.id=$2 AND r.version=$3 AND r.content_hash=$4 AND r.status='PUBLISHED' FOR SHARE OF h`,
        [devBootstrapWorkspaceId, ref.id, ref.version, ref.contentHash],
      )) as { content: Record<string, unknown> & { createdBy?: string; endpoint?: string; connectionRef?: { id?: string; version?: number }; mappingRef?: unknown; profileConfiguration?: { value?: { projectDiscriminatorStrategy?: string } }; capabilityConfigurations?: { capabilityKey: string; exactContractVersion: string; operations?: { operation: string }[]; externalScope: unknown }[] } }[];
      if (
        rows.length !== 1 ||
        rows[0]!.content.createdBy !== actor ||
        integrationConfigurationHash(table, rows[0]!.content) !== ref.contentHash
      )
        throw new Error("DEV_JIRA_BINDING_REFERENCE_CONFLICT");
      return rows[0]!.content;
    };
    const connection = await current("connection", refs.connection);
    const profile = await current("connector_profile", refs.profile);
    const mapping = await current("connector_mapping", refs.mapping);
    if (
      profile.connectionRef?.id !== refs.connection.id ||
      profile.connectionRef?.version !== refs.connection.version ||
      pilotContentHash(profile.mappingRef) !== pilotContentHash(refs.mapping) ||
      profile.profileConfiguration?.value?.projectDiscriminatorStrategy !== "LABEL" ||
      connection.endpoint !== "https://tasks.sberdevices.ru"
    )
      throw new Error("DEV_JIRA_BINDING_REFERENCE_CONFLICT");
    if (mattermostCreate) {
      try {
        readDevMmCreateTarget({ profile, mapping });
      } catch {
        throw new Error("DEV_JIRA_BINDING_REFERENCE_CONFLICT");
      }
    }
    const capabilities = profile.capabilityConfigurations;
    const capability = capabilities?.find(
      (item) =>
        item.capabilityKey === "operational-work-item" && item.exactContractVersion === "1.0.0",
    );
    if (
      !capability ||
      capabilities?.length !== 1 ||
      capability.operations?.length !== 2 ||
      !["request.create", "request.read"].every((operation) =>
        capability.operations?.some((item: { operation: string }) => item.operation === operation) === true,
      )
    )
      throw new Error("DEV_JIRA_BINDING_REFERENCE_CONFLICT");
    const semantic = {
      key: selectedBindingKey,
      dataClassificationKey: "INTERNAL",
      entries: ["QA_REQUEST_AUTHORITY", "SOURCE_CONTEXT"].map((logicalRole) => ({
        logicalRole,
        capabilityKey: "operational-work-item",
        exactContractVersion: "1.0.0",
        environmentScope: "NON_PROD",
        classificationCeilingKey: "INTERNAL",
        profileRef: refs.profile,
        externalScope: capability.externalScope,
      })),
    };
    const contentHash = integrationConfigurationHash("project_integration_binding", {
      ...semantic,
      revisionId: "deterministic",
    }) as `sha256:${string}`;
    const ref: DevJiraPublishedRef = { id: selectedBindingId, version: 1, contentHash };
    const rows = (await manager.query(
      "SELECT h.id,h.key,h.project_id,h.current_published_version,r.status,r.content,r.content_hash FROM project_integration_binding_headers h LEFT JOIN project_integration_binding_revisions r ON r.workspace_id=h.workspace_id AND r.project_id=h.project_id AND r.header_id=h.id AND r.version=1 WHERE h.workspace_id=$1 AND (h.id=$2 OR (h.project_id=$3 AND h.key=$4)) FOR UPDATE OF h",
      [devBootstrapWorkspaceId, selectedBindingId, devBootstrapProjectId, selectedBindingKey],
    )) as { id: string; key: string; project_id: string; current_published_version: number | null; status: string; content_hash: string; content: Record<string, unknown> & { createdBy?: string } }[];
    let resume = false;
    if (rows.length) {
      const row = rows[0]!;
      if (
        rows.length !== 1 ||
        row.id !== selectedBindingId ||
        row.key !== selectedBindingKey ||
        row.project_id !== devBootstrapProjectId ||
        (row.current_published_version !== 1 && !(mattermostCreate &&
          env.AWP_DEV_MM_JIRA_CREATE_ENABLED === "true" && row.current_published_version === null)) ||
        row.status !== "PUBLISHED" ||
        row.content_hash !== contentHash ||
        row.content.createdBy !== actor ||
        integrationConfigurationHash("project_integration_binding", row.content) !== contentHash
      )
        throw new Error("DEV_JIRA_BINDING_CONFLICT");
      resume = row.current_published_version === null;
    } else {
      const revisionId = randomUUID();
      const content = {
        ...semantic,
        id: selectedBindingId,
        revisionId,
        workspaceId: devBootstrapWorkspaceId,
        projectId: devBootstrapProjectId,
        version: 1,
        createdAt: new Date().toISOString(),
        createdBy: actor,
        authorizationBasis: {
          kind: "PROJECT",
          policyVersion: "DEV_BOOTSTRAP",
          membershipRef: { id: actor, version: 1 },
          roleAssignmentRefs: [],
          entitlementRefs: [],
          skillContext: "NOT_APPLICABLE",
        },
      };
      await manager.query(
        "INSERT INTO project_integration_binding_headers(id,workspace_id,project_id,key,current_published_version,row_version) VALUES($1,$2,$3,$4,1,1)",
        [selectedBindingId, devBootstrapWorkspaceId, devBootstrapProjectId, selectedBindingKey],
      );
      await manager.query(
        "INSERT INTO project_integration_binding_revisions(id,workspace_id,project_id,header_id,version,status,content,content_hash,created_at) VALUES($1,$2,$3,$4,1,'PUBLISHED',$5,$6,clock_timestamp())",
        [
          revisionId,
          devBootstrapWorkspaceId,
          devBootstrapProjectId,
          selectedBindingId,
          JSON.stringify(content),
          contentHash,
        ],
      );
      await manager.query(
        "INSERT INTO integration_validation_reports(id,workspace_id,project_id,subject_kind,subject_id,subject_version,outcome,content_hash,report,created_at) VALUES($1,$2,$3,'BINDING',$4,1,'VALID',$5,$6,clock_timestamp())",
        [
          randomUUID(),
          devBootstrapWorkspaceId,
          devBootstrapProjectId,
          selectedBindingId,
          contentHash,
          JSON.stringify({
            checks: [{ key: "dev-bootstrap-fixed-demo-binding", outcome: "PASS" }],
            actor: { kind: "SERVICE", principalId: actor },
            demo: true,
          }),
        ],
      );
      const correlation = randomUUID();
      await manager.query(
        "INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes) VALUES($1,$2,$3,clock_timestamp(),$4,'jira-binding.bootstrap','SUCCEEDED','DEV_BOOTSTRAP',$5,$5,NULL,'INTERNAL',$6)",
        [
          randomUUID(),
          devBootstrapWorkspaceId,
          devBootstrapProjectId,
          { kind: "SERVICE", principalId: actor, serviceKey: "dev-runtime-bootstrap" },
          correlation,
          { demo: true, ref },
        ],
      );
    }
    const document = {
      provider: "jira",
      projects: [
        {
          projectId: devBootstrapProjectId,
          connectorKey: "jira.operational-authority",
          endpoint: "https://tasks.sberdevices.ru",
          integrationBindingRef: ref,
          profileRef: refs.profile,
          connectionRef: refs.connection,
        },
      ],
    };
    const runtimeRef = {
      id: mattermostCreate ? "mm-jira-create-binding" : "qa-jira-binding",
      version: 1,
      contentHash: pilotContentHash(document) as `sha256:${string}`,
    };
    const net = (await manager.query(
      "SELECT semantic_body FROM runtime_configuration_revisions WHERE workspace_id=$1 AND configuration_id='qa-jira-network' AND version=1",
      [devBootstrapWorkspaceId],
    )) as { semantic_body: { validUntil: string } }[];
    if (net.length !== 1) throw new Error("DEV_JIRA_BINDING_NETWORK_REQUIRED");
    const validUntil = net[0]!.semantic_body.validUntil;
    const repository = new RuntimeConfigurationRepository();
    const heads = (await manager.query(
      "SELECT current_version,current_hash,state,kind FROM runtime_configuration_headers WHERE workspace_id=$1 AND configuration_id=$2 FOR UPDATE",
      [devBootstrapWorkspaceId, runtimeRef.id],
    )) as { current_version: number; current_hash: string; state: string; kind: string }[];
    if (heads.length) {
      const head = heads[0]!;
      if (
        heads.length !== 1 ||
        head.current_version !== 1 ||
        head.current_hash !== runtimeRef.contentHash ||
        head.state !== "PUBLISHED" ||
        head.kind !== "CONNECTOR_BINDING"
      )
        throw new Error("DEV_JIRA_BINDING_CONFLICT");
      const value = await repository.current(
        manager,
        { workspaceId: devBootstrapWorkspaceId, projectId: devBootstrapProjectId },
        runtimeRef,
        "CONNECTOR_BINDING",
      );
      if (
        value.publishedBy !== actor ||
        value.validUntil !== validUntil ||
        value.projectIds.length !== 1 ||
        value.projectIds[0] !== devBootstrapProjectId ||
        pilotContentHash(value.document) !== runtimeRef.contentHash
      )
        throw new Error("DEV_JIRA_BINDING_CONFLICT");
    } else {
      const correlation = randomUUID();
      await repository.publish(
        manager,
        {
          schemaVersion: 1,
          workspaceId: devBootstrapWorkspaceId,
          projectIds: [devBootstrapProjectId],
          kind: "CONNECTOR_BINDING",
          ref: runtimeRef,
          document,
          publishedBy: actor,
          publishedAt: new Date().toISOString(),
          validUntil,
          correlationId: correlation,
        },
        0,
      );
      await manager.query(
        "INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes) VALUES($1,$2,$3,clock_timestamp(),$4,'jira-runtime-binding.bootstrap','SUCCEEDED','DEV_BOOTSTRAP',$5,$5,NULL,'INTERNAL',$6)",
        [
          randomUUID(),
          devBootstrapWorkspaceId,
          devBootstrapProjectId,
          { kind: "SERVICE", principalId: actor, serviceKey: "dev-runtime-bootstrap" },
          correlation,
          { demo: true, ref: runtimeRef },
        ],
      );
    }
    if (resume) {
      await manager.query(`UPDATE project_integration_binding_headers
        SET current_published_version=1,row_version=row_version+1
        WHERE workspace_id=$1 AND project_id=$2 AND id=$3`,
      [devBootstrapWorkspaceId, devBootstrapProjectId, selectedBindingId]);
      const correlation = randomUUID();
      await manager.query(`INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,
        reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes)
        VALUES($1,$2,$3,clock_timestamp(),$4,'jira-binding.resume','SUCCEEDED','DEV_BOOTSTRAP',
          $5,$5,NULL,'INTERNAL',$6)`,
      [randomUUID(), devBootstrapWorkspaceId, devBootstrapProjectId,
        { kind: "SERVICE", principalId: actor, serviceKey: "dev-runtime-bootstrap" }, correlation, { ref }]);
    }
    return { integrationBindingRef: ref, ref: runtimeRef, document, validUntil };
  });
}
