import { randomUUID } from "node:crypto";

import type { DataSource } from "typeorm";

import { appendOnboarding } from "../../apps/api/src/extensions/onboarding/durable-http.ts";
import { localEvidencePolicies } from "../../apps/api/src/local/local-evidence-integrity.ts";
import { evidenceContentHash } from "../../packages/competency-qa/src/index.ts";
import {
  createOnboardingRevision,
  createProjectRegistryRevision,
  type ExactRevisionRef,
  pilotContentHash,
} from "../../packages/platform-core/src/index.ts";
import { devPilotPrincipalId } from "../../packages/runtime-composition/src/pilot/dev-pilot-proof.ts";
import {
  devQaProjectId,
  devQaWorkspaceId,
} from "../../packages/runtime-composition/src/pilot/dev-qa-config.ts";
import {
  localPersonaIds,
  localSeedIds,
} from "../../packages/runtime-composition/src/seed/local-seed.ts";
import { publishDevQaPolicies } from "../../tools/deploy/dev-qa-policy-bootstrap.mts";

/** Install a test persona from the existing requester seed and a published project onboarding.
 * This fixture never inserts a fence, SERVICE proof or command admission. */
export async function seedDevPilotFixture(
  source: DataSource,
  env: NodeJS.ProcessEnv,
  bindingRef: ExactRevisionRef,
  stage: "DRAFT" | "SHADOW" | "PILOT_ACTIVE" = "PILOT_ACTIVE",
): Promise<void> {
  const scope = { workspaceId: devQaWorkspaceId, projectId: devQaProjectId };
  const seed = localPersonaIds["requester.alpha"];
  await publishDevQaPolicies(source, env);
  await source.transaction(async (manager) => {
    const originals = (await manager.query(
      "SELECT kind,subject,display_name FROM identities WHERE id=$1",
      [seed],
    )) as { kind: string; subject: string; display_name: string }[];
    if (originals.length !== 1 || originals[0]!.kind !== "HUMAN")
      throw new Error("TEST_SEED_PERSONA_REQUIRED");
    const grants = (await manager.query(
      `SELECT permissions FROM role_assignments WHERE workspace_id=$1 AND project_id=$2 AND principal_id=$3 AND effect='ALLOW'`,
      [localSeedIds.workspaceFunctional, localSeedIds.alpha, seed],
    )) as { permissions: string[] }[];
    if (!grants.some((row) => row.permissions.includes("qa.request.confirm")))
      throw new Error("TEST_SEED_CONFIRM_PERMISSION_REQUIRED");
    await manager.query(
      "INSERT INTO workspace_memberships(id,workspace_id,principal_id,state,valid_from) VALUES($1,$2,$3,'ACTIVE',clock_timestamp()-interval '1 minute')",
      [randomUUID(), scope.workspaceId, devPilotPrincipalId],
    );
    await manager.query(
      `INSERT INTO role_assignments(id,workspace_id,project_id,principal_id,role_key,effect,permissions,valid_from,project_access_scope,classification_ceiling_key)
       SELECT $1,$2,$3,$4,role_key,effect,permissions,clock_timestamp()-interval '1 minute','SELECTED_PROJECTS',classification_ceiling_key
       FROM role_assignments WHERE workspace_id=$5 AND project_id=$6 AND principal_id=$7 AND role_key='requester' AND effect='ALLOW' AND permissions @> '["qa.request.confirm"]'::jsonb LIMIT 1`,
      [
        randomUUID(),
        scope.workspaceId,
        scope.projectId,
        devPilotPrincipalId,
        localSeedIds.workspaceFunctional,
        localSeedIds.alpha,
        seed,
      ],
    );
    await manager.query(
      `INSERT INTO project_entitlements(id,workspace_id,project_id,principal_id,effect,classification_ceiling_key,permissions,valid_from)
       SELECT $1,$2,$3,$4,effect,classification_ceiling_key,permissions,clock_timestamp()-interval '1 minute'
       FROM project_entitlements WHERE workspace_id=$5 AND project_id=$6 AND principal_id=$7 AND effect='ALLOW' AND permissions @> '["qa.request.confirm"]'::jsonb LIMIT 1`,
      [
        randomUUID(),
        scope.workspaceId,
        scope.projectId,
        devPilotPrincipalId,
        localSeedIds.workspaceFunctional,
        localSeedIds.alpha,
        seed,
      ],
    );
    const existingContexts = (await manager.query(
      "SELECT context_id FROM qa_project_context_headers_v2 WHERE workspace_id=$1 AND project_id=$2",
      [scope.workspaceId, scope.projectId],
    )) as { context_id: string }[];
    if (existingContexts.length > 1) throw new Error("TEST_DEMO_CONTEXT_REQUIRED");
    if (existingContexts.length === 0) {
      const contextId = randomUUID();
      const human = {
        kind: "HUMAN",
        principalId: seed,
        roleKey: "requester",
        authorizationBasisHash: evidenceContentHash("fixture-grant"),
        authenticationContextRef: "verified-fixture-session",
      };
      const context = { ...scope, ...localEvidencePolicies, checklistPolicyRefs: [] };
      await manager.query(
        "INSERT INTO qa_project_context_headers_v2(context_id,workspace_id,project_id,current_version,current_published_version) VALUES($1,$2,$3,1,1)",
        [contextId, scope.workspaceId, scope.projectId],
      );
      await manager.query(
        "INSERT INTO qa_project_context_revisions_v2(revision_id,context_id,workspace_id,project_id,version,state,environment_refs,test_data_catalog_refs,account_pool_refs,policy_refs,maximum_classification_key,resource_version,published_at,created_by,published_by,semantic_body,content_hash) VALUES($1,$2,$3,$4,1,'PUBLISHED','[]','[]','[]',$5,'INTERNAL',1,$6,$7,$7,$8,$9)",
        [
          randomUUID(),
          contextId,
          scope.workspaceId,
          scope.projectId,
          localEvidencePolicies,
          new Date().toISOString(),
          human,
          context,
          evidenceContentHash(context),
        ],
      );
    }
    const contexts = (await manager.query(
      `SELECT r.context_id,r.version,r.content_hash FROM qa_project_context_headers_v2 h
       JOIN qa_project_context_revisions_v2 r ON (r.workspace_id,r.project_id,r.context_id,r.version)=(h.workspace_id,h.project_id,h.context_id,h.current_published_version)
       WHERE h.workspace_id=$1 AND h.project_id=$2 AND r.state='PUBLISHED'`,
      [scope.workspaceId, scope.projectId],
    )) as { context_id: string; version: number; content_hash: `sha256:${string}` }[];
    if (contexts.length !== 1) throw new Error("TEST_DEMO_CONTEXT_REQUIRED");
    const context = contexts[0]!;
    const basisRef = {
      id: randomUUID(),
      version: 1,
      contentHash: pilotContentHash("fixture") as `sha256:${string}`,
    };
    const actor = {
      kind: "HUMAN" as const,
      principalId: devPilotPrincipalId,
      roleKey: "requester",
      authorizationBasisRef: basisRef,
      authenticationContextRef: basisRef,
    };
    const now = new Date().toISOString();
    const registry = createProjectRegistryRevision({
      ...scope,
      revisionId: randomUUID(),
      version: 1,
      key: "DEMO",
      name: "Demo",
      ownerIds: [devPilotPrincipalId],
      criticalityKey: "STANDARD",
      dataClassificationKey: "INTERNAL",
      verificationStatus: "CURRENT",
      reason: "Disposable fixture",
      createdBy: actor,
      createdAt: now,
    });
    await manager.query(
      `INSERT INTO project_registry_revisions(revision_id,workspace_id,project_id,version,project_key,project_name,owner_ids,criticality_key,data_classification_key,verification_status,reason,created_by,created_at,semantic_body,content_hash)
       VALUES($1,$2,$3,1,$4,$5,$6,$7,$8,'CURRENT',$9,$10,$11,$12,$13)`,
      [
        registry.revisionId,
        scope.workspaceId,
        scope.projectId,
        registry.key,
        registry.name,
        JSON.stringify(registry.ownerIds),
        registry.criticalityKey,
        registry.dataClassificationKey,
        registry.reason,
        devPilotPrincipalId,
        now,
        registry,
        registry.contentHash,
      ],
    );
    const onboarding = createOnboardingRevision({
      ...scope,
      revisionId: randomUUID(),
      onboardingId: randomUUID(),
      version: 1,
      stage,
      qaCapabilityMode: "MANUAL_ONLY",
      operationalState: "ACTIVE",
      intendedCapabilityMode: "MANUAL_ONLY",
      projectRegistryRef: {
        id: registry.revisionId,
        version: 1,
        contentHash: registry.contentHash,
      },
      bindingRef,
      qaProjectContextRef: {
        id: context.context_id,
        version: context.version,
        contentHash: context.content_hash,
      },
      starterEntitlementSetHash: pilotContentHash([]) as `sha256:${string}`,
      gateResultRefs: [],
      ownerSetHash: pilotContentHash([devPilotPrincipalId]) as `sha256:${string}`,
      reasonCode: "FIXTURE",
      reason: "Disposable fixture",
      actor,
      correlationId: randomUUID(),
      createdAt: now,
    });
    await manager.query(
      "INSERT INTO project_onboarding_headers(onboarding_id,workspace_id,project_id,current_version,current_stage,current_capability_mode,current_operational_state,intended_capability_mode,created_at,updated_at) VALUES($1,$2,$3,1,$5,'MANUAL_ONLY','ACTIVE','MANUAL_ONLY',$4,$4)",
      [onboarding.onboardingId, scope.workspaceId, scope.projectId, now, stage],
    );
    await appendOnboarding(manager, onboarding);
  });
}
