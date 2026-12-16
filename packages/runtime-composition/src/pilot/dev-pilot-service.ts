import { randomUUID } from "node:crypto";

import type { DataSource, EntityManager } from "typeorm";

import { pilotContentHash, type PilotRecord } from "@awp/platform-core";
import { PilotRepository } from "@awp/platform-persistence-typeorm";

import { devJiraOnlyWorker } from "./deployment-config.ts";
import { matchesDevOnboardingPin } from "./dev-onboarding-pin.ts";
import {
  devPilotCohortId,
  devPilotFenceId,
  devPilotPrincipalId,
  devPilotScope,
  devPilotServiceProofSchema,
  verifyDevPilotServiceProof,
} from "./dev-pilot-proof.ts";
import { PublishedPilotFence } from "./published-fence.ts";
import { assertDeploymentStartupBinding, type DeploymentStartup } from "./startup.ts";

type RecordRow = {
  record_id: string;
  current_version: number;
  current_hash: string;
  semantic_body: Omit<PilotRecord, "contentHash">;
};

type FenceRef = { id: string; version: number; contentHash: string };

export function validateDevPreviousFence(
  record: PilotRecord,
  head: { recordId: string; version: number },
  scope: { workspaceId: string; projectId: string },
  expected: { deploymentRef: FenceRef; cohortRef: FenceRef; startsAt: unknown; expiresAt: unknown },
): { deploymentStale: boolean; cohortStale: boolean; instanceId: string } {
  const body = record.body as Record<string, unknown>;
  const validRef = (value: unknown): value is FenceRef => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const ref = value as Record<string, unknown>;
    return Object.keys(ref).sort().join(",") === "contentHash,id,version" &&
      typeof ref.id === "string" && ref.id.length > 0 &&
      typeof ref.version === "number" && Number.isSafeInteger(ref.version) && ref.version > 0 &&
      typeof ref.contentHash === "string" && /^sha256:[a-f0-9]{64}$/u.test(ref.contentHash);
  };
  if (
    !body || typeof body !== "object" || Array.isArray(body) ||
    record.id !== devPilotFenceId || head.recordId !== record.id || head.version !== record.version ||
    record.kind !== "FENCE" || record.schemaVersion !== 1 ||
    record.workspaceId !== scope.workspaceId || record.projectId !== scope.projectId ||
    typeof body.runtimeInstanceId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(body.runtimeInstanceId) ||
    !validRef(body.deploymentRef) || !validRef(body.cohortRef) ||
    pilotContentHash(body) !== pilotContentHash({
      schemaVersion: 1, mode: "COHORT_WRITES", environment: "NON_PROD",
      deploymentRef: body.deploymentRef, cohortRef: body.cohortRef,
      runtimeInstanceId: body.runtimeInstanceId, startsAt: expected.startsAt,
      expiresAt: expected.expiresAt, revoked: false,
    })
  ) throw new Error("DEV_PILOT_FENCE_CONTENT_MISMATCH");
  return {
    deploymentStale: pilotContentHash(body.deploymentRef) !== pilotContentHash(expected.deploymentRef),
    cohortStale: pilotContentHash(body.cohortRef) !== pilotContentHash(expected.cohortRef),
    instanceId: body.runtimeInstanceId,
  };
}

function decode(row: RecordRow): PilotRecord {
  return { ...row.semantic_body, contentHash: row.current_hash };
}

export async function loadDevPreviousFence(
  manager: Pick<EntityManager, "query">,
  fences: RecordRow[],
  scope: { workspaceId: string; projectId: string },
  expected: { deploymentRef: FenceRef; cohortRef: FenceRef; startsAt: unknown; expiresAt: unknown },
  env: NodeJS.ProcessEnv,
) {
  if (fences.length > 1) throw new Error("DEV_PILOT_FENCE_MULTIPLE_HEADS");
  const prior = fences[0];
  if (!prior) return undefined;
  const old = decode(prior);
  if (!(await verifyDevPilotServiceProof(manager, old, env)))
    throw new Error("DEV_PILOT_FENCE_PROOF_INVALID");
  return validateDevPreviousFence(old, { recordId: prior.record_id, version: prior.current_version }, scope, expected);
}

/** Called only after the worker is registered and before its health server starts. */
export async function publishDevWorkerFence(
  source: DataSource,
  startup: DeploymentStartup,
  env: NodeJS.ProcessEnv = process.env,
  startupStep?: (step: string) => void,
): Promise<void> {
  const policy = startup.policy;
  const scope = { workspaceId: policy.workspaceId, projectId: policy.projectIds[0] ?? "" };
  if (
    !devJiraOnlyWorker({ component: startup.component, env }) ||
    !devPilotScope(scope, env) ||
    policy.projectIds.length !== 1
  )
    throw new Error("DEV_PILOT_FENCE_SCOPE_DENIED");
  assertDeploymentStartupBinding(startup, "worker", policy);
  const stale = await source.transaction("SERIALIZABLE", async (manager) => {
    const registrations = (await manager.query(
      `SELECT instance_id FROM pilot_runtime_registrations WHERE instance_id=$1 AND workspace_id=$2
       AND deployment_id=$3 AND deployment_version=$4 AND component='worker' AND state='ACTIVE'
       AND expires_at>clock_timestamp() AND config_digest=$5 AND image_digest=$6 FOR SHARE`,
      [
        startup.instanceId,
        scope.workspaceId,
        policy.deploymentId,
        policy.version,
        pilotContentHash(policy),
        policy.imageDigest,
      ],
    )) as unknown[];
    if (registrations.length !== 1) throw new Error("DEV_PILOT_FENCE_RUNTIME_DENIED");
    const read = async (kind: "COHORT" | "FENCE" | "DEPLOYMENT"): Promise<RecordRow[]> =>
      (await manager.query(
        `SELECT h.record_id,h.current_version,h.current_hash,r.semantic_body FROM pilot_record_headers h
         JOIN pilot_record_revisions r ON (r.workspace_id,r.project_id,r.record_id,r.version,r.content_hash)=(h.workspace_id,h.project_id,h.record_id,h.current_version,h.current_hash)
         WHERE h.workspace_id=$1 AND h.project_id=$2 AND h.kind=$3 LIMIT 2 FOR SHARE OF h,r`,
        [scope.workspaceId, scope.projectId, kind],
      )) as RecordRow[];
    const deployments = await read("DEPLOYMENT");
    const deployed = deployments[0];
    if (
      deployments.length !== 1 ||
      !deployed ||
      deployed.record_id !== policy.deploymentId ||
      deployed.current_version !== policy.version ||
      pilotContentHash(deployed.semantic_body) !== deployed.current_hash ||
      pilotContentHash(deployed.semantic_body.body) !== pilotContentHash(policy)
    )
      throw new Error("DEV_PILOT_FENCE_DEPLOYMENT_DENIED");
    const deploymentRef = {
      id: deployed.record_id,
      version: deployed.current_version,
      contentHash: deployed.current_hash as `sha256:${string}`,
    };
    startupStep?.("cohort");
    const cohorts = await read("COHORT"),
      cohortRow = cohorts[0];
    if (!cohortRow) throw new Error("DEV_PILOT_FENCE_COHORT_NOT_FOUND");
    if (cohorts.length !== 1) throw new Error("DEV_PILOT_FENCE_COHORT_CONTENT_MISMATCH");
    if (!(await verifyDevPilotServiceProof(manager, decode(cohortRow), env)))
      throw new Error("DEV_PILOT_FENCE_COHORT_PROOF_INVALID");
    const cohort = cohortRow.semantic_body.body as Record<string, unknown>;
    if (
      !cohort ||
      typeof cohort !== "object" ||
      cohort.schema !== "urn:awp:demo:pilot-cohort:v1" ||
      cohort.cohortId !== devPilotCohortId ||
      cohort.version !== 1 ||
      cohort.state !== "CURRENT" ||
      !Array.isArray(cohort.userIds) ||
      pilotContentHash(cohort.userIds) !== pilotContentHash([devPilotPrincipalId]) ||
      !Array.isArray(cohort.projects) ||
      cohort.projects.length !== 1 ||
      !cohort.projects[0] ||
      typeof cohort.projects[0] !== "object" ||
      (cohort.projects[0] as Record<string, unknown>).workspaceId !== scope.workspaceId ||
      (cohort.projects[0] as Record<string, unknown>).projectId !== scope.projectId
    )
      throw new Error("DEV_PILOT_FENCE_COHORT_CONTENT_MISMATCH");
    const { contentHash: cohortHash, ...cohortBody } = cohort;
    if (
      pilotContentHash(cohortBody) !== cohortHash ||
      typeof cohort.startAt !== "string" ||
      typeof cohort.endAt !== "string" ||
      !Number.isFinite(Date.parse(cohort.startAt)) ||
      !Number.isFinite(Date.parse(cohort.endAt)) ||
      Date.parse(cohort.startAt) >= Date.parse(cohort.endAt)
    )
      throw new Error("DEV_PILOT_FENCE_COHORT_CONTENT_MISMATCH");
    if (
      Date.parse(cohort.startAt as string) > Date.now() ||
      Date.parse(cohort.endAt as string) <= Date.now()
    )
      throw new Error("DEV_PILOT_FENCE_COHORT_EXPIRED");
    const onboarding = (await manager.query(
      `SELECT r.semantic_body FROM project_onboarding_headers h JOIN project_onboarding_revisions r
       ON (r.workspace_id,r.project_id,r.onboarding_id,r.version)=(h.workspace_id,h.project_id,h.onboarding_id,h.current_version)
       WHERE h.workspace_id=$1 AND h.project_id=$2 AND h.current_operational_state='ACTIVE' FOR SHARE OF h,r`,
      [scope.workspaceId, scope.projectId],
    )) as { semantic_body: unknown }[];
    const pin = (
      cohort.projects[0] as { onboardingRef: Parameters<typeof matchesDevOnboardingPin>[2] }
    ).onboardingRef;
    if (onboarding.length !== 1) throw new Error("DEV_PILOT_FENCE_ONBOARDING_NOT_ACTIVE");
    if (!(await matchesDevOnboardingPin(manager, scope, pin, env)))
      throw new Error("DEV_PILOT_FENCE_ONBOARDING_PIN_MISMATCH");
    const cohortRef = {
      id: cohortRow.record_id,
      version: cohortRow.current_version,
      contentHash: cohortRow.current_hash as `sha256:${string}`,
    };
    if (
      !(await new PublishedPilotFence(
        source,
        scope.workspaceId,
        [scope.projectId],
        "qa.request.confirm",
        { component: "worker", env },
      ).authorize(scope, {
        principalId: devPilotPrincipalId,
        purpose: "BUSINESS",
        deploymentRef,
        cohortRef,
        fenceRef: cohortRef,
      }))
    )
      throw new Error("DEV_PILOT_FENCE_MEMBER_DENIED");
    startupStep?.("fence");
    const fences = await read("FENCE"),
      prior = fences[0];
    const staleRefs = await loadDevPreviousFence(manager, fences, scope, {
      deploymentRef, cohortRef, startsAt: cohort.startAt, expiresAt: cohort.endAt,
    }, env);
    if (staleRefs && !staleRefs.deploymentStale && !staleRefs.cohortStale && staleRefs.instanceId === startup.instanceId) return;
    const actors = (await manager.query(
      "SELECT id FROM identities WHERE issuer='urn:awp:bootstrap' AND subject='dev-runtime-configuration' AND kind='SERVICE' FOR SHARE",
    )) as { id: string }[];
    if (actors.length !== 1) throw new Error("DEV_PILOT_FENCE_SERVICE_DENIED");
    const actorId = actors[0]!.id,
      correlationId = randomUUID(),
      now = new Date();
    const fence = {
      schemaVersion: 1,
      mode: "COHORT_WRITES",
      environment: "NON_PROD",
      deploymentRef,
      cohortRef,
      runtimeInstanceId: startup.instanceId,
      startsAt: cohort.startAt,
      expiresAt: cohort.endAt,
      revoked: false,
    };
    const body = {
      schemaVersion: 1 as const,
      kind: "FENCE" as const,
      id: devPilotFenceId,
      version: (prior?.current_version ?? 0) + 1,
      ...scope,
      actorRef: actorId,
      correlationId,
      createdAt: now.toISOString(),
      body: fence as PilotRecord["body"],
    };
    const record: PilotRecord = { ...body, contentHash: pilotContentHash(body) };
    const subject = {
      schema: devPilotServiceProofSchema,
      kind: "FENCE",
      ...scope,
      recordId: record.id,
      version: record.version,
      recordHash: record.contentHash,
      servicePrincipalId: actorId,
    };
    await new PilotRepository(source).publish(record, prior?.current_version ?? 0, manager);
    await manager.query(
      `INSERT INTO approvals(id,workspace_id,project_id,action_kind,action_id,subject_schema_id,subject_schema_version,subject,subject_hash,decision_state,effect_authorization_state,initiator_id,approver_id,expires_at,row_version,created_at)
       VALUES($1,$2,$3,'DEV_PILOT_FENCE_PUBLISH',$4,$5,1,$6,$7,'APPROVED','CONSUMED',$8,NULL,$9,1,$10)`,
      [
        randomUUID(),
        scope.workspaceId,
        scope.projectId,
        correlationId,
        devPilotServiceProofSchema,
        subject,
        pilotContentHash(subject),
        actorId,
        cohort.endAt,
        now,
      ],
    );
    await manager.query(
      `INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes)
       VALUES($1,$2,$3,$4,$5,'pilot.demo-fence.publish','SUCCEEDED','DEV_BOOTSTRAP',$6,$6,NULL,'INTERNAL',$7)`,
      [
        randomUUID(),
        scope.workspaceId,
        scope.projectId,
        now,
        { kind: "SERVICE", principalId: actorId, serviceKey: "dev-worker" },
        correlationId,
        {
          fenceId: record.id,
          version: record.version,
          contentHash: record.contentHash,
          runtimeInstanceId: startup.instanceId,
        },
      ],
    );
    return staleRefs;
  });
  if (stale?.deploymentStale) console.log("DEV_PILOT_FENCE_STALE_DEPLOYMENT_REF");
  if (stale?.cohortStale) console.log("DEV_PILOT_FENCE_STALE_COHORT_REF");
}
