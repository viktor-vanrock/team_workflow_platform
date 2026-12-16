import { randomUUID } from "node:crypto";

import type { DataSource } from "typeorm";

import { pilotContentHash } from "../../packages/platform-core/src/index.ts";
import { RuntimeConfigurationRepository } from "../../packages/platform-persistence-typeorm/src/index.ts";
import {
  devMattermostEnabled,
  devMattermostEndpoint,
} from "../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { devBootstrapProjectId, devBootstrapWorkspaceId } from "./dev-bootstrap-policies.mts";
import {
  generateDevJiraNetworkPolicy,
  publishDevJiraNetworkPolicy,
} from "./dev-jira-network-bootstrap.mts";

export function generateDevMattermostNetworkPolicy(env: NodeJS.ProcessEnv) {
  if (
    !devMattermostEnabled(env, {
      workspaceId: devBootstrapWorkspaceId,
      projectId: devBootstrapProjectId,
    })
  )
    throw new Error("DEV_MATTERMOST_NETWORK_ENVIRONMENT_DENIED");
  const previous = generateDevJiraNetworkPolicy(env);
  const document = {
    ...previous.document,
    deadlineMs: 10_000,
    endpoints: [...previous.document.endpoints, devMattermostEndpoint()],
  };
  return {
    previous,
    document,
    validUntil: previous.validUntil,
    ref: {
      id: previous.ref.id,
      version: 2,
      contentHash: pilotContentHash(document) as `sha256:${string}`,
    },
  };
}

export async function publishDevMattermostNetworkChain(source: DataSource, env: NodeJS.ProcessEnv) {
  const { ref } = generateDevMattermostNetworkPolicy(env);
  const heads = (await source.query(
    "SELECT current_version FROM runtime_configuration_headers WHERE workspace_id=$1 AND configuration_id=$2",
    [devBootstrapWorkspaceId, ref.id],
  )) as { current_version: number }[];
  if (heads.length > 1) throw new Error("DEV_MATTERMOST_NETWORK_POLICY_CONFLICT");
  if (!heads.length || heads[0]!.current_version === 1)
    await publishDevJiraNetworkPolicy(source, env);
  return await publishDevMattermostNetworkPolicy(source, env);
}

export async function publishDevMattermostNetworkPolicy(
  source: DataSource,
  env: NodeJS.ProcessEnv,
) {
  const { previous, document, validUntil, ref } = generateDevMattermostNetworkPolicy(env);
  return await source.transaction("SERIALIZABLE", async (manager) => {
    await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `dev-jira-network:${devBootstrapWorkspaceId}`,
    ]);
    const identities = (await manager.query(
      "SELECT id,kind FROM identities WHERE issuer='urn:awp:bootstrap' AND subject='dev-runtime-configuration' FOR SHARE",
    )) as { id: string; kind: string }[];
    if (identities.length !== 1 || identities[0]!.kind !== "SERVICE")
      throw new Error("DEV_MATTERMOST_NETWORK_IDENTITY_CONFLICT");
    const actorId = identities[0]!.id;
    const oldRows = (await manager.query(
      `SELECT r.semantic_body,r.publication_hash,r.content_hash,r.kind,r.published_by,r.valid_until,
        array_agg(p.project_id::text ORDER BY p.project_id::text) AS project_ids
       FROM runtime_configuration_revisions r JOIN runtime_configuration_projects p
         ON (p.workspace_id,p.configuration_id,p.version)=(r.workspace_id,r.configuration_id,r.version)
       WHERE r.workspace_id=$1 AND r.configuration_id=$2 AND r.version=1
       GROUP BY r.workspace_id,r.configuration_id,r.version`,
      [devBootstrapWorkspaceId, ref.id],
    )) as {
      semantic_body: Record<string, unknown> & {
        document: unknown;
        ref: unknown;
        projectIds: unknown;
        validUntil: string;
        publishedBy: string;
      };
      publication_hash: string;
      content_hash: string;
      kind: string;
      published_by: string;
      valid_until: Date;
      project_ids: string[];
    }[];
    const old = oldRows[0];
    if (
      oldRows.length !== 1 ||
      !old ||
      old.kind !== "NETWORK_POLICY" ||
      old.semantic_body.schemaVersion !== 1 ||
      old.semantic_body.workspaceId !== devBootstrapWorkspaceId ||
      old.semantic_body.kind !== "NETWORK_POLICY" ||
      old.content_hash !== previous.ref.contentHash ||
      old.published_by !== actorId ||
      old.semantic_body.publishedBy !== actorId ||
      old.semantic_body.validUntil !== validUntil ||
      new Date(old.valid_until).getTime() !== Date.parse(validUntil) ||
      pilotContentHash(old.semantic_body) !== old.publication_hash ||
      pilotContentHash(old.semantic_body.document) !== previous.ref.contentHash ||
      pilotContentHash(old.semantic_body.ref) !== pilotContentHash(previous.ref) ||
      pilotContentHash(old.semantic_body.projectIds) !==
        pilotContentHash([devBootstrapProjectId]) ||
      old.project_ids.length !== 1 ||
      old.project_ids[0] !== devBootstrapProjectId
    )
      throw new Error("DEV_MATTERMOST_NETWORK_POLICY_CONFLICT");
    const heads = (await manager.query(
      "SELECT current_version,current_hash,state,kind,row_version FROM runtime_configuration_headers WHERE workspace_id=$1 AND configuration_id=$2 FOR UPDATE",
      [devBootstrapWorkspaceId, ref.id],
    )) as {
      current_version: number;
      current_hash: string;
      state: string;
      kind: string;
      row_version: string;
    }[];
    const head = heads[0];
    if (heads.length !== 1 || !head || head.state !== "PUBLISHED" || head.kind !== "NETWORK_POLICY")
      throw new Error("DEV_MATTERMOST_NETWORK_POLICY_CONFLICT");
    const repository = new RuntimeConfigurationRepository();
    if (head.current_version === ref.version) {
      if (head.current_hash !== ref.contentHash)
        throw new Error("DEV_MATTERMOST_NETWORK_POLICY_CONFLICT");
      const current = await repository.current(
        manager,
        { workspaceId: devBootstrapWorkspaceId, projectId: devBootstrapProjectId },
        ref,
        "NETWORK_POLICY",
      );
      if (
        current.publishedBy !== actorId ||
        current.validUntil !== validUntil ||
        current.projectIds.length !== 1 ||
        current.projectIds[0] !== devBootstrapProjectId ||
        pilotContentHash(current.document) !== ref.contentHash
      )
        throw new Error("DEV_MATTERMOST_NETWORK_POLICY_CONFLICT");
      return ref;
    }
    if (head.current_version !== 1 || head.current_hash !== previous.ref.contentHash)
      throw new Error("DEV_MATTERMOST_NETWORK_POLICY_CONFLICT");
    await repository.publish(
      manager,
      {
        schemaVersion: 1,
        workspaceId: devBootstrapWorkspaceId,
        projectIds: [devBootstrapProjectId],
        kind: "NETWORK_POLICY",
        ref,
        document,
        publishedBy: actorId,
        publishedAt: new Date().toISOString(),
        validUntil,
        correlationId: randomUUID(),
      },
      Number(head.row_version),
    );
    const correlation = randomUUID();
    await manager.query(
      "INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes) VALUES($1,$2,NULL,clock_timestamp(),$3,'runtime-config.bootstrap','SUCCEEDED','DEV_BOOTSTRAP',$4,$4,NULL,'INTERNAL',$5)",
      [
        randomUUID(),
        devBootstrapWorkspaceId,
        { kind: "SERVICE", principalId: actorId, serviceKey: "dev-runtime-bootstrap" },
        correlation,
        { kind: "NETWORK_POLICY", ref },
      ],
    );
    return ref;
  });
}
