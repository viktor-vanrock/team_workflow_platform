import { randomUUID } from "node:crypto";

import type { DataSource } from "typeorm";

import { pilotContentHash } from "../../packages/platform-core/src/index.ts";
import { RuntimeConfigurationRepository } from "../../packages/platform-persistence-typeorm/src/index.ts";
import {
  devMattermostChannelId,
  devMattermostEnabled,
} from "../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import {
  devQaProjectId,
  devQaWorkspaceId,
} from "../../packages/runtime-composition/src/pilot/dev-qa-config.ts";
import { generateDevJiraNetworkPolicy } from "./dev-jira-network-bootstrap.mts";
import { generateDevMattermostMembershipEvidence } from "./dev-mattermost-membership-evidence.mts";

const evidenceId = "qa-mattermost-membership-evidence";

export async function publishDevMattermostMembershipEvidence(
  source: DataSource,
  env: NodeJS.ProcessEnv,
  scope: Readonly<{ workspaceId: string; projectId: string; channelId: string }>,
) {
  if (!devMattermostEnabled(env, scope) || scope.channelId !== devMattermostChannelId)
    throw new Error("DEV_MATTERMOST_MEMBERSHIP_SCOPE_DENIED");
  const validUntil = generateDevJiraNetworkPolicy(env).validUntil;
  return await source.transaction("SERIALIZABLE", async (manager) => {
    await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `dev-mattermost-membership:${devQaWorkspaceId}`,
    ]);
    const identities = (await manager.query(
      "SELECT id,kind FROM identities WHERE issuer='urn:awp:bootstrap' AND subject='dev-runtime-configuration' FOR SHARE",
    )) as { id: string; kind: string }[];
    if (identities.length !== 1 || identities[0]!.kind !== "SERVICE")
      throw new Error("DEV_MATTERMOST_MEMBERSHIP_IDENTITY_REQUIRED");
    const actorId = identities[0]!.id;
    const projects = (await manager.query(
      "SELECT id FROM projects WHERE workspace_id=$1 AND id=$2 AND state='ACTIVE' FOR SHARE",
      [devQaWorkspaceId, devQaProjectId],
    )) as unknown[];
    if (projects.length !== 1) throw new Error("DEV_MATTERMOST_MEMBERSHIP_PROJECT_REQUIRED");
    const heads = (await manager.query(
      "SELECT current_version,current_hash,state,kind FROM runtime_configuration_headers WHERE workspace_id=$1 AND configuration_id=$2 FOR UPDATE",
      [devQaWorkspaceId, evidenceId],
    )) as {
      current_version: number;
      current_hash: `sha256:${string}`;
      state: string;
      kind: string;
    }[];
    const repository = new RuntimeConfigurationRepository();
    if (heads.length) {
      const head = heads[0]!;
      if (
        heads.length !== 1 ||
        head.current_version !== 1 ||
        head.state !== "PUBLISHED" ||
        head.kind !== "INPUT_PACKAGE"
      )
        throw new Error("DEV_MATTERMOST_MEMBERSHIP_CONFLICT");
      const ref = { id: evidenceId, version: 1, contentHash: head.current_hash };
      const current = await repository.current(manager, scope, ref, "INPUT_PACKAGE");
      const recordedAt = current.document.recordedAt;
      if (typeof recordedAt !== "string") throw new Error("DEV_MATTERMOST_MEMBERSHIP_CONFLICT");
      const expected = generateDevMattermostMembershipEvidence({ env, ...scope, recordedAt });
      if (
        current.publishedBy !== actorId ||
        current.validUntil !== validUntil ||
        current.projectIds.length !== 1 ||
        current.projectIds[0] !== scope.projectId ||
        expected.hash !== ref.contentHash ||
        pilotContentHash(current.document) !== expected.hash
      )
        throw new Error("DEV_MATTERMOST_MEMBERSHIP_CONFLICT");
      const audits = (await manager.query(
        "SELECT actor,attributes FROM audit_events WHERE workspace_id=$1 AND project_id=$2 AND action='mattermost-demo-membership.bootstrap'",
        [scope.workspaceId, scope.projectId],
      )) as { actor: { kind?: string; principalId?: string }; attributes: { ref?: unknown } }[];
      if (
        audits.length !== 1 ||
        audits[0]!.actor.kind !== "SERVICE" ||
        audits[0]!.actor.principalId !== actorId ||
        pilotContentHash(audits[0]!.attributes.ref) !== pilotContentHash(ref)
      )
        throw new Error("DEV_MATTERMOST_MEMBERSHIP_CONFLICT");
      return { ref, document: current.document };
    }
    const recordedAt = new Date().toISOString();
    const evidence = generateDevMattermostMembershipEvidence({ env, ...scope, recordedAt });
    const ref = { id: evidenceId, version: 1, contentHash: evidence.hash as `sha256:${string}` };
    const correlationId = randomUUID();
    await repository.publish(
      manager,
      {
        schemaVersion: 1,
        workspaceId: scope.workspaceId,
        projectIds: [scope.projectId],
        kind: "INPUT_PACKAGE",
        ref,
        document: evidence.document,
        publishedBy: actorId,
        publishedAt: recordedAt,
        validUntil,
        correlationId,
      },
      0,
    );
    await manager.query(
      "INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes) VALUES($1,$2,$3,clock_timestamp(),$4,'mattermost-demo-membership.bootstrap','SUCCEEDED','DEV_BOOTSTRAP',$5,$5,NULL,'INTERNAL',$6)",
      [
        randomUUID(),
        scope.workspaceId,
        scope.projectId,
        { kind: "SERVICE", principalId: actorId, serviceKey: "dev-runtime-bootstrap" },
        correlationId,
        { ref },
      ],
    );
    return { ref, document: evidence.document };
  });
}
