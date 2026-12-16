import { createHash, randomUUID } from "node:crypto";

import type { DataSource } from "typeorm";

import {
  qaCompetencyManifestV16,
  qaValidationWorkTypeDefinitionV16,
} from "@awp/competency-qa/node";

const hash = (value: unknown) =>
  `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;

export async function activateQaDemoCreateOnly(
  source: DataSource,
  workspaceId: string,
  environment: Readonly<{ AWP_ENVIRONMENT?: string; AWP_SUPERADMIN_ENVIRONMENT?: string }>,
): Promise<void> {
  if (
    environment.AWP_ENVIRONMENT !== "NON_PROD" ||
    environment.AWP_SUPERADMIN_ENVIRONMENT !== "dev"
  )
    throw new Error("QA_DEMO_CREATE_ONLY_ENVIRONMENT_REQUIRED");
  await source.transaction(async (manager) => {
    await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `qa-demo-create-only:${workspaceId}`,
    ]);
    const incompatible = (await manager.query(
      `SELECT 1 FROM project_integration_binding_headers h JOIN project_integration_binding_revisions b
       ON b.workspace_id=h.workspace_id AND b.project_id=h.project_id AND b.header_id=h.id AND b.version=h.current_published_version
       CROSS JOIN LATERAL jsonb_array_elements(b.content->'entries') e
       JOIN connector_profile_revisions p ON p.workspace_id=h.workspace_id AND p.header_id=(e->'profileRef'->>'id')::uuid AND p.version=(e->'profileRef'->>'version')::int
       WHERE h.workspace_id=$1 AND b.status='PUBLISHED' AND e->>'logicalRole'='QA_REQUEST_AUTHORITY'
         AND COALESCE(p.content#>>'{profileConfiguration,value,projectDiscriminatorStrategy}',p.content->>'projectDiscriminatorStrategy','CUSTOM_FIELD') <> 'LABEL' LIMIT 1`,
      [workspaceId],
    )) as readonly unknown[];
    if (incompatible.length) throw new Error("QA_DEMO_CUSTOM_FIELD_BINDING_FORBIDDEN");
    const manifestHash = hash(qaCompetencyManifestV16),
      definitionHash = hash(qaValidationWorkTypeDefinitionV16);
    await manager.query(
      `INSERT INTO competency_pack_registrations(id,pack_key,pack_version,manifest_schema_version,required_core_contract_range,manifest_payload,manifest_hash,registration_status,registered_at)
       VALUES($1,'competency-qa','1.6.0',1,'>=1.0.0 <2.0.0',$2,$3,'REGISTERED',clock_timestamp()) ON CONFLICT(pack_key,pack_version) DO NOTHING`,
      [randomUUID(), JSON.stringify(qaCompetencyManifestV16), manifestHash],
    );
    const [pack] = (await manager.query(
      "SELECT id,manifest_hash,registration_status FROM competency_pack_registrations WHERE pack_key='competency-qa' AND pack_version='1.6.0'",
    )) as readonly { id: string; manifest_hash: string; registration_status: string }[];
    if (!pack || pack.manifest_hash !== manifestHash || pack.registration_status !== "REGISTERED")
      throw new Error("QA_DEMO_MANIFEST_CONFLICT");
    await manager.query(
      `INSERT INTO work_type_definitions(id,pack_registration_id,work_type_key,definition_version,intake_schema,intake_schema_hash,required_capabilities,definition_payload,definition_hash,lifecycle_status,registered_at)
       VALUES($1,$2,'qa.validation','1.6.0',$3,$4,$5,$6,$7,'ACTIVE',clock_timestamp()) ON CONFLICT(work_type_key,definition_version) DO NOTHING`,
      [
        randomUUID(),
        pack.id,
        JSON.stringify(qaValidationWorkTypeDefinitionV16.intakeSchemaRef),
        qaValidationWorkTypeDefinitionV16.intakeSchemaRef.digest,
        JSON.stringify(qaValidationWorkTypeDefinitionV16.capabilityRequirements),
        JSON.stringify(qaValidationWorkTypeDefinitionV16),
        definitionHash,
      ],
    );
    const [definition] = (await manager.query(
      "SELECT id,pack_registration_id,definition_hash,lifecycle_status FROM work_type_definitions WHERE work_type_key='qa.validation' AND definition_version='1.6.0'",
    )) as readonly {
      id: string;
      pack_registration_id: string;
      definition_hash: string;
      lifecycle_status: string;
    }[];
    if (
      !definition ||
      definition.pack_registration_id !== pack.id ||
      definition.definition_hash !== definitionHash ||
      definition.lifecycle_status !== "ACTIVE"
    )
      throw new Error("QA_DEMO_DEFINITION_CONFLICT");
    const rows = (await manager.query(
      `UPDATE workspace_work_types SET active_definition_id=$2,changed_by=(SELECT id FROM identities WHERE issuer='urn:awp:bootstrap' AND subject='qa-workspace'),changed_at=clock_timestamp(),reason='Dev create-only Jira demo',row_version=row_version+1
       WHERE workspace_id=$1 AND work_type_key='qa.validation' AND active_definition_id<>$2 RETURNING id`,
      [workspaceId, definition.id],
    )) as readonly { id: string }[];
    if (!rows.length) {
      const [current] = (await manager.query(
        "SELECT active_definition_id FROM workspace_work_types WHERE workspace_id=$1 AND work_type_key='qa.validation'",
        [workspaceId],
      )) as readonly { active_definition_id: string }[];
      if (!current || current.active_definition_id !== definition.id)
        throw new Error("QA_DEMO_WORKSPACE_WORK_TYPE_REQUIRED");
    }
  });
}
