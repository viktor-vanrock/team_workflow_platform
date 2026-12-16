import { randomUUID } from "node:crypto";

import type { DataSource, EntityManager } from "typeorm";

import {
  DenyByDefaultAuthorizationPolicy,
  pilotContentHash,
  type PilotRecord,
} from "../../packages/platform-core/src/index.ts";
import {
  PilotRepository,
  TypeOrmCorporateScopedAccessRepository,
} from "../../packages/platform-persistence-typeorm/src/index.ts";
import { devPilotPrincipalId } from "../../packages/runtime-composition/src/pilot/dev-pilot-proof.ts";
import { matchesDevOnboardingPin } from "../../packages/runtime-composition/src/pilot/dev-onboarding-pin.ts";
import {
  devQaProjectId,
  devQaWorkspaceId,
} from "../../packages/runtime-composition/src/pilot/dev-qa-config.ts";

export type DemoPilotSet = Readonly<{ memberPrincipalId: string }>;
export const demoCohortId = "78470b6e-e7fa-4daa-9bdd-6a15f89a5d30";
export const demoServiceProofSchema = "urn:awp:demo:pilot-service-confirmation:v1";

/** Publish only the fixed demo cohort; never grant authority to its member. */
export async function publishDevPilotCohort(
  source: DataSource,
  manager: EntityManager,
  input: Readonly<{
    workspaceId: string;
    projectId: string;
    actorId: string;
    env: NodeJS.ProcessEnv;
    demoSet?: DemoPilotSet;
  }>,
): Promise<void> {
  if (
    !manager.queryRunner?.isTransactionActive ||
    input.env.AWP_ENVIRONMENT !== "NON_PROD" ||
    input.env.AWP_SUPERADMIN_ENVIRONMENT !== "dev" ||
    input.workspaceId !== devQaWorkspaceId ||
    input.projectId !== devQaProjectId
  )
    throw new Error("DEV_PILOT_COHORT_SCOPE_DENIED");
  const scope = { workspaceId: input.workspaceId, projectId: input.projectId };
  const demoCohortPrincipalId = input.demoSet?.memberPrincipalId ?? devPilotPrincipalId;
  await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
    `dev-pilot-cohort:${input.workspaceId}:${input.projectId}`,
  ]);
  const identities = (await manager.query(
    "SELECT id,issuer,subject,kind FROM identities WHERE id=ANY($1::uuid[]) FOR SHARE",
    [[input.actorId, demoCohortPrincipalId]],
  )) as { id: string; issuer: string; subject: string; kind: string }[];
  const actor = identities.find((value) => value.id === input.actorId);
  const member = identities.find((value) => value.id === demoCohortPrincipalId);
  if (
    actor?.kind !== "SERVICE" ||
    actor.issuer !== "urn:awp:bootstrap" ||
    actor.subject !== "dev-runtime-configuration"
  )
    throw new Error("DEV_PILOT_COHORT_SERVICE_DENIED");
  if (!member || member.kind !== "HUMAN") throw new Error("DEV_PILOT_COHORT_MEMBER_DENIED");
  const projectScope = { kind: "PROJECT" as const, ...scope };
  const access = new TypeOrmCorporateScopedAccessRepository(manager);
  const [workspace, project] = await Promise.all([
    access.getWorkspace({ kind: "WORKSPACE", workspaceId: input.workspaceId }),
    access.getProject(projectScope),
  ]);
  if (workspace?.state !== "ACTIVE" || project?.state !== "ACTIVE")
    throw new Error("DEV_PILOT_COHORT_SCOPE_DENIED");
  const now = new Date();
  const allowed = new DenyByDefaultAuthorizationPolicy().decide({
    context: {
      scope: projectScope,
      actor: {
        kind: "HUMAN",
        principalId: member.id,
        issuer: member.issuer,
        subject: member.subject,
      },
      correlationId: "dev-pilot-cohort",
      causationId: "dev-pilot-cohort",
    },
    permission: "qa.request.confirm",
    resourceClassification: project.classification,
    facts: await access.authorizationFacts(projectScope, member.id, now),
    at: now,
    operationClass: "MUTATE",
    projectOperationalState: "ACTIVE",
  }).allowed;
  if (!allowed) throw new Error("DEV_PILOT_COHORT_MEMBER_DENIED");
  const onboarding = (await manager.query(
    `SELECT h.onboarding_id,h.current_version,h.current_stage,h.current_operational_state,
            r.revision_id,r.semantic_body,r.content_hash
       FROM project_onboarding_headers h JOIN project_onboarding_revisions r
       ON (r.workspace_id,r.project_id,r.onboarding_id,r.version)=(h.workspace_id,h.project_id,h.onboarding_id,h.current_version)
       WHERE h.workspace_id=$1 AND h.project_id=$2 FOR SHARE OF h,r`,
    [scope.workspaceId, scope.projectId],
  )) as {
    onboarding_id: string;
    current_version: number;
    current_stage: string;
    current_operational_state: string;
    revision_id: string;
    semantic_body: Record<string, unknown>;
    content_hash: string;
  }[];
  const current = onboarding[0];
  if (!current || onboarding.length !== 1)
    throw new Error("DEV_PILOT_COHORT_ONBOARDING_UNAVAILABLE");
  const { contentHash, ...onboardingBody } = current.semantic_body;
  if (
    contentHash !== current.content_hash ||
    pilotContentHash(onboardingBody) !== current.content_hash ||
    onboardingBody.workspaceId !== scope.workspaceId ||
    onboardingBody.projectId !== scope.projectId ||
    onboardingBody.onboardingId !== current.onboarding_id ||
    onboardingBody.revisionId !== current.revision_id ||
    onboardingBody.version !== current.current_version ||
    onboardingBody.stage !== current.current_stage ||
    onboardingBody.operationalState !== current.current_operational_state
  )
    throw new Error("DEV_PILOT_COHORT_ONBOARDING_UNAVAILABLE");
  if (current.current_operational_state !== "ACTIVE")
    throw new Error("DEV_PILOT_COHORT_ONBOARDING_UNAVAILABLE");
  const cohortBody = {
    schema: "urn:awp:demo:pilot-cohort:v1",
    cohortId: demoCohortId,
    version: 1,
    state: "CURRENT",
    projects: [
      {
        ...scope,
        onboardingRef: {
          id: current.revision_id,
          version: current.current_version,
          contentHash: current.content_hash,
        },
      },
    ],
    userIds: [demoCohortPrincipalId],
    startAt: "1970-01-01T00:00:00.000Z",
    endAt: "2099-01-01T00:00:00.000Z",
  };
  const cohort = { ...cohortBody, contentHash: pilotContentHash(cohortBody) };
  const existing = (await manager.query(
    `SELECT h.record_id,h.current_version,h.current_hash,r.semantic_body
       FROM pilot_record_headers h JOIN pilot_record_revisions r
       ON (r.workspace_id,r.project_id,r.record_id,r.version,r.content_hash)=(h.workspace_id,h.project_id,h.record_id,h.current_version,h.current_hash)
       WHERE h.workspace_id=$1 AND h.project_id=$2 AND h.kind='COHORT' LIMIT 2 FOR SHARE OF h,r`,
    [scope.workspaceId, scope.projectId],
  )) as {
    record_id: string;
    current_version: number;
    current_hash: string;
    semantic_body: Omit<PilotRecord, "contentHash">;
  }[];
  if (existing.length) {
    const row = existing[0]!;
    const existingBody = row.semantic_body.body as unknown as {
      projects?: {
        workspaceId: string;
        projectId: string;
        onboardingRef: Parameters<typeof matchesDevOnboardingPin>[2];
      }[];
    };
    const existingProject =
      Array.isArray(existingBody?.projects) && existingBody.projects.length === 1
        ? existingBody.projects[0]
        : undefined;
    if (
      existing.length !== 1 ||
      row.record_id !== demoCohortId ||
      row.current_version !== 1 ||
      pilotContentHash(row.semantic_body) !== row.current_hash ||
      row.semantic_body.actorRef !== actor.id ||
      !existingProject ||
      existingProject.workspaceId !== scope.workspaceId ||
      existingProject.projectId !== scope.projectId ||
      !(await matchesDevOnboardingPin(manager, scope, existingProject.onboardingRef, input.env)) ||
      pilotContentHash(row.semantic_body.body) !==
        pilotContentHash({
          ...cohortBody,
          projects: [{ ...scope, onboardingRef: existingProject.onboardingRef }],
          contentHash: pilotContentHash({
            ...cohortBody,
            projects: [{ ...scope, onboardingRef: existingProject.onboardingRef }],
          }),
        })
    )
      throw new Error("DEV_PILOT_COHORT_CONFLICT");
    const proofs = (await manager.query(
      `SELECT subject,subject_hash,initiator_id,approver_id FROM approvals
       WHERE workspace_id=$1 AND project_id=$2 AND action_id=$3 AND action_kind='DEV_PILOT_COHORT_PUBLISH'
       AND subject_schema_id=$4 AND subject_schema_version=1 AND decision_state='APPROVED' AND effect_authorization_state='CONSUMED'`,
      [scope.workspaceId, scope.projectId, row.semantic_body.correlationId, demoServiceProofSchema],
    )) as {
      subject: unknown;
      subject_hash: string;
      initiator_id: string;
      approver_id: string | null;
    }[];
    const proof = proofs[0];
    if (
      proofs.length !== 1 ||
      !proof ||
      proof.initiator_id !== actor.id ||
      proof.approver_id !== null ||
      proof.subject_hash !== pilotContentHash(proof.subject) ||
      pilotContentHash(proof.subject) !==
        pilotContentHash({
          schema: demoServiceProofSchema,
          kind: "COHORT",
          ...scope,
          recordId: demoCohortId,
          version: 1,
          recordHash: row.current_hash,
          servicePrincipalId: actor.id,
        })
    )
      throw new Error("DEV_PILOT_COHORT_CONFLICT");
    return;
  }
  const correlationId = randomUUID();
  const body = {
    schemaVersion: 1 as const,
    kind: "COHORT" as const,
    id: demoCohortId,
    version: 1,
    ...scope,
    actorRef: actor.id,
    correlationId,
    createdAt: now.toISOString(),
    body: cohort as unknown as PilotRecord["body"],
  };
  const record: PilotRecord = { ...body, contentHash: pilotContentHash(body) };
  const subject = {
    schema: demoServiceProofSchema,
    kind: "COHORT",
    ...scope,
    recordId: demoCohortId,
    version: 1,
    recordHash: record.contentHash,
    servicePrincipalId: actor.id,
  };
  await new PilotRepository(source).publish(record, 0, manager);
  await manager.query(
    `INSERT INTO approvals(id,workspace_id,project_id,action_kind,action_id,subject_schema_id,subject_schema_version,subject,subject_hash,decision_state,effect_authorization_state,initiator_id,approver_id,expires_at,row_version,created_at)
     VALUES($1,$2,$3,'DEV_PILOT_COHORT_PUBLISH',$4,$5,1,$6,$7,'APPROVED','CONSUMED',$8,NULL,$9,1,$10)`,
    [
      randomUUID(),
      scope.workspaceId,
      scope.projectId,
      correlationId,
      demoServiceProofSchema,
      subject,
      pilotContentHash(subject),
      actor.id,
      cohort.endAt,
      now,
    ],
  );
  await manager.query(
    `INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes)
     VALUES($1,$2,$3,$4,$5,'pilot.demo-cohort.publish','SUCCEEDED','DEV_BOOTSTRAP',$6,$6,NULL,'INTERNAL',$7)`,
    [
      randomUUID(),
      scope.workspaceId,
      scope.projectId,
      now,
      { kind: "SERVICE", principalId: actor.id, serviceKey: "dev-runtime-bootstrap" },
      correlationId,
      { cohortId: demoCohortId, contentHash: record.contentHash, memberId: demoCohortPrincipalId },
    ],
  );
}
