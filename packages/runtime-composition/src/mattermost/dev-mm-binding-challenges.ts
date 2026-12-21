import { randomUUID } from "node:crypto";

import type { DataSource, EntityManager } from "typeorm";

import { pilotContentHash } from "@awp/platform-core";

import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import {
  createDevMmBindingCredentials,
  devMmBindingVerifiers,
  verifyDevMmBindingCredentials,
} from "./dev-mm-binding-credentials.ts";
import { resolveDevMmPollBinding } from "./dev-mm-poll-binding.ts";
import {
  devMmPollConnectionId,
  devMmPollingEnabled,
  devMmPollProviderNamespace,
} from "./dev-mm-poll-policy.ts";

type Env = Readonly<Record<string, string | undefined>>;
type Result = "OK" | "INVALID" | "EXPIRED" | "LOCKED" | "CONFLICT";
const scope = [devQaWorkspaceId, devQaProjectId, devMmPollConnectionId, devMmPollProviderNamespace];
const userIdPattern = /^[a-z0-9]{26}$/u;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function authorize(env: Env, component: string, expected: string): void {
  if (
    component !== expected ||
    !devMmPollingEnabled(env) ||
    env.AWP_DEV_HERMES_MM_BINDING_ENABLED !== "true"
  )
    throw new Error("DEV_MM_BINDING_DENIED");
}

async function lock(manager: EntityManager): Promise<void> {
  await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
    `dev-mm-poll:${devQaWorkspaceId}`,
  ]);
}

async function human(manager: EntityManager, principalId: string): Promise<boolean> {
  if (!uuidPattern.test(principalId)) return false;
  const rows = (await manager.query("SELECT id FROM identities WHERE id=$1 AND kind='HUMAN' FOR SHARE", [
    principalId,
  ])) as unknown[];
  return rows.length === 1;
}

async function audit(
  manager: EntityManager,
  principalId: string,
  action: string,
  id: string,
): Promise<void> {
  const eventId = randomUUID();
  await manager.query(
    "INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes) VALUES($1,$2,$3,clock_timestamp(),$4,$5,'SUCCEEDED','DEV_MM_BINDING',$1,$1,NULL,'INTERNAL',$6)",
    [eventId, devQaWorkspaceId, devQaProjectId, { kind: "HUMAN", principalId }, action, { bindingId: id }],
  );
}

export async function issueDevMmBindingChallenge(
  source: DataSource,
  env: Env,
  externalUserId: string,
): Promise<{ token: string; code: string } | null> {
  authorize(env, "worker", "worker");
  if (!userIdPattern.test(externalUserId)) return null;
  return await source.transaction("SERIALIZABLE", async (manager) => {
    await lock(manager);
    if ((await resolveDevMmPollBinding(manager, env, externalUserId)) !== null) return null;
    await manager.query(
      "UPDATE dev_mm_binding_challenges SET state='EXPIRED' WHERE workspace_id=$1 AND project_id=$2 AND connection_header_id=$3 AND provider_namespace=$4 AND external_user_id=$5 AND state='PENDING' AND expires_at<=clock_timestamp()",
      [...scope, externalUserId],
    );
    const active = (await manager.query(
      "SELECT id FROM dev_mm_binding_challenges WHERE workspace_id=$1 AND project_id=$2 AND connection_header_id=$3 AND provider_namespace=$4 AND external_user_id=$5 AND state='PENDING' FOR UPDATE",
      [...scope, externalUserId],
    )) as unknown[];
    if (active.length) return null;
    const credentials = createDevMmBindingCredentials();
    const verifiers = devMmBindingVerifiers(credentials.token, credentials.code)!;
    await manager.query(
      "INSERT INTO dev_mm_binding_challenges(id,workspace_id,project_id,connection_header_id,provider_namespace,external_user_id,token_hash,code_verifier,created_at,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp(),clock_timestamp()+interval '9 minutes 59 seconds')",
      [randomUUID(), ...scope, externalUserId, verifiers.tokenHash, verifiers.codeVerifier],
    );
    return credentials;
  });
}

export async function consumeDevMmBindingChallenge(
  source: DataSource,
  env: Env,
  principalId: string,
  token: string,
  code: string,
): Promise<Result> {
  authorize(env, "api", "api");
  const verifiers = devMmBindingVerifiers(token, code);
  if (!verifiers || !uuidPattern.test(principalId)) return "INVALID";
  return await source.transaction("SERIALIZABLE", async (manager) => {
    await lock(manager);
    if (!(await human(manager, principalId))) return "INVALID";
    const rows = (await manager.query(
      "SELECT id,external_user_id,token_hash,code_verifier,state,failed_attempts,expires_at<=clock_timestamp() AS expired FROM dev_mm_binding_challenges WHERE workspace_id=$1 AND project_id=$2 AND connection_header_id=$3 AND provider_namespace=$4 AND token_hash=$5 FOR UPDATE",
      [...scope, verifiers.tokenHash],
    )) as { id: string; external_user_id: string; token_hash: Buffer; code_verifier: Buffer; state: string; failed_attempts: number; expired: boolean }[];
    if (rows.length !== 1 || rows[0]!.state !== "PENDING") return "INVALID";
    const challenge = rows[0]!;
    if (challenge.expired) {
      await manager.query("UPDATE dev_mm_binding_challenges SET state='EXPIRED' WHERE id=$1", [challenge.id]);
      return "EXPIRED";
    }
    if (!verifyDevMmBindingCredentials(token, code, challenge.token_hash, challenge.code_verifier)) {
      const locked = challenge.failed_attempts + 1 >= 5;
      await manager.query(
        "UPDATE dev_mm_binding_challenges SET failed_attempts=failed_attempts+1,state=CASE WHEN failed_attempts+1>=5 THEN 'LOCKED' ELSE 'PENDING' END WHERE id=$1",
        [challenge.id],
      );
      return locked ? "LOCKED" : "INVALID";
    }
    if ((await resolveDevMmPollBinding(manager, env, challenge.external_user_id)) !== null)
      return "CONFLICT";
    const existing = (await manager.query(
      "SELECT id FROM external_principal_bindings WHERE workspace_id=$1 AND connection_header_id=$2 AND provider_namespace=$3 AND external_principal_kind='EXTERNAL_HUMAN' AND state IN ('PENDING','VERIFIED','CONFLICT') AND (external_principal_id=$4 OR principal_id=$5) FOR UPDATE",
      [devQaWorkspaceId, devMmPollConnectionId, devMmPollProviderNamespace, challenge.external_user_id, principalId],
    )) as unknown[];
    if (existing.length) return "CONFLICT";
    const bindingId = randomUUID();
    const evidence = pilotContentHash({ challengeId: challenge.id, principalId, bindingId });
    await manager.query(
      "INSERT INTO external_principal_bindings(id,workspace_id,connection_header_id,provider_namespace,external_principal_kind,external_principal_id,principal_id,state,verification_method,verification_evidence_hash,verified_by,verified_at,created_at,updated_at) VALUES($1,$2,$3,$4,'EXTERNAL_HUMAN',$5,$6,'VERIFIED','DEV_MM_SSO_CHALLENGE',$7,$6,clock_timestamp(),clock_timestamp(),clock_timestamp())",
      [bindingId, devQaWorkspaceId, devMmPollConnectionId, devMmPollProviderNamespace, challenge.external_user_id, principalId, evidence],
    );
    await manager.query(
      "UPDATE dev_mm_binding_challenges SET state='CONSUMED',consumed_at=clock_timestamp(),consumed_by=$2 WHERE id=$1",
      [challenge.id, principalId],
    );
    await audit(manager, principalId, "dev.mattermost.binding.create", bindingId);
    return "OK";
  });
}

export async function revokeDevMmBinding(
  source: DataSource,
  env: Env,
  principalId: string,
): Promise<Result> {
  authorize(env, "api", "api");
  if (!uuidPattern.test(principalId)) return "INVALID";
  return await source.transaction("SERIALIZABLE", async (manager) => {
    await lock(manager);
    if (!(await human(manager, principalId))) return "INVALID";
    const rows = (await manager.query(
      "SELECT id,external_principal_id FROM external_principal_bindings WHERE workspace_id=$1 AND connection_header_id=$2 AND provider_namespace=$3 AND principal_id=$4 AND external_principal_kind='EXTERNAL_HUMAN' AND state='VERIFIED' AND verified_at IS NOT NULL AND revoked_at IS NULL FOR UPDATE",
      [devQaWorkspaceId, devMmPollConnectionId, devMmPollProviderNamespace, principalId],
    )) as { id: string; external_principal_id: string }[];
    if (rows.length !== 1) return "INVALID";
    const binding = rows[0]!;
    if ((await resolveDevMmPollBinding(manager, env, binding.external_principal_id)) !== principalId)
      return "CONFLICT";
    await manager.query(
      "UPDATE external_principal_bindings SET state='REVOKED',revoked_by=$2,revoked_at=clock_timestamp(),revoke_reason='DEV_SELF_SERVICE',resource_version=resource_version+1,updated_at=clock_timestamp() WHERE id=$1",
      [binding.id, principalId],
    );
    await audit(manager, principalId, "dev.mattermost.binding.revoke", binding.id);
    return "OK";
  });
}
