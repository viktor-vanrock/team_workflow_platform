import type { EntityManager } from "typeorm";

import { pilotContentHash,type PilotRecord } from "@awp/platform-core";

import { devQaProjectId, devQaWorkspaceId } from "./dev-qa-config.ts";

export const devPilotCohortId = "78470b6e-e7fa-4daa-9bdd-6a15f89a5d30";
export const devPilotFenceId = "ec69fc95-6eef-408b-9976-6d80c1e86e73";
export const devPilotPrincipalId = "816449ad-e01d-44da-a2db-2df4622fd45a";
export const devPilotServiceProofSchema = "urn:awp:demo:pilot-service-confirmation:v1";

type QueryPort = Pick<EntityManager, "query">;

export function devPilotScope(
  scope: { workspaceId: string; projectId: string },
  env: NodeJS.ProcessEnv,
): boolean {
  return (
    env.AWP_ENVIRONMENT === "NON_PROD" &&
    env.AWP_SUPERADMIN_ENVIRONMENT === "dev" &&
    scope.workspaceId === devQaWorkspaceId &&
    scope.projectId === devQaProjectId
  );
}

/** The service schema has no human approver and binds one exact immutable record. */
export async function verifyDevPilotServiceProof(
  db: QueryPort,
  record: PilotRecord,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  if (
    !devPilotScope(record, env) ||
    !["COHORT", "FENCE"].includes(record.kind) ||
    record.id !== (record.kind === "COHORT" ? devPilotCohortId : devPilotFenceId)
  )
    return false;
  const { contentHash, ...body } = record;
  if (pilotContentHash(body) !== contentHash) return false;
  const rows = (await db.query(
    `SELECT ap.subject,ap.subject_hash,ap.initiator_id,ap.approver_id,i.kind,i.issuer,i.subject AS identity_subject
       FROM approvals ap JOIN identities i ON i.id=ap.initiator_id
       WHERE ap.workspace_id=$1 AND ap.project_id=$2 AND ap.action_id=$3 AND ap.action_kind=$4
       AND ap.subject_schema_id=$5 AND ap.subject_schema_version=1
       AND ap.decision_state='APPROVED' AND ap.effect_authorization_state='CONSUMED'`,
    [
      record.workspaceId,
      record.projectId,
      record.correlationId,
      `DEV_PILOT_${record.kind}_PUBLISH`,
      devPilotServiceProofSchema,
    ],
  )) as {
    subject: unknown;
    subject_hash: string;
    initiator_id: string;
    approver_id: string | null;
    kind: string;
    issuer: string;
    identity_subject: string;
  }[];
  const proof = rows[0];
  const expected = {
    schema: devPilotServiceProofSchema,
    kind: record.kind,
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    recordId: record.id,
    version: record.version,
    recordHash: record.contentHash,
    servicePrincipalId: record.actorRef,
  };
  return (
    rows.length === 1 &&
    !!proof &&
    proof.kind === "SERVICE" &&
    proof.issuer === "urn:awp:bootstrap" &&
    proof.identity_subject === "dev-runtime-configuration" &&
    proof.initiator_id === record.actorRef &&
    proof.approver_id === null &&
    proof.subject_hash === pilotContentHash(proof.subject) &&
    proof.subject_hash === pilotContentHash(expected)
  );
}
