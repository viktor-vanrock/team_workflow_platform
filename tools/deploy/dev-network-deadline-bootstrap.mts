import { randomUUID } from "node:crypto";

import type { DataSource } from "typeorm";

import { pilotContentHash } from "../../packages/platform-core/src/index.ts";
import { RuntimeConfigurationRepository } from "../../packages/platform-persistence-typeorm/src/index.ts";
import { devBootstrapProjectId, devBootstrapWorkspaceId } from "./dev-bootstrap-policies.mts";
import { generateDevGitLabNetworkPolicy } from "./dev-gitlab-network-bootstrap.mts";
import { generateDevJiraNetworkPolicy } from "./dev-jira-network-bootstrap.mts";
import { generateDevMattermostNetworkPolicy } from "./dev-mattermost-network-bootstrap.mts";

export function generateDevNetworkDeadlinePolicy(
  env: NodeJS.ProcessEnv,
  mattermost: boolean,
  gitlab: boolean,
) {
  const previous = gitlab
    ? generateDevGitLabNetworkPolicy(env, mattermost)
    : mattermost
      ? generateDevMattermostNetworkPolicy(env)
      : generateDevJiraNetworkPolicy(env);
  const document = { ...previous.document, deadlineMs: 25_000 };
  const ref = {
    id: previous.ref.id,
    version: gitlab ? 2 : mattermost ? 3 : 2,
    contentHash: pilotContentHash(document) as `sha256:${string}`,
  };
  return {
    kind: "NETWORK_POLICY" as const,
    previous,
    document,
    ref,
    validUntil: previous.validUntil,
  };
}

export async function publishDevNetworkDeadlinePolicy(
  source: DataSource,
  env: NodeJS.ProcessEnv,
  mattermost: boolean,
  gitlab: boolean,
) {
  const {
    previous: originalPrevious,
    document,
    ref,
    validUntil,
  } = generateDevNetworkDeadlinePolicy(env, mattermost, gitlab);
  let previous = originalPrevious;
  return source.transaction("SERIALIZABLE", async (manager) => {
    await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `dev-jira-network:${devBootstrapWorkspaceId}`,
    ]);
    const identities = (await manager.query(
      "SELECT id,kind FROM identities WHERE issuer='urn:awp:bootstrap' AND subject='dev-runtime-configuration' FOR SHARE",
    )) as { id: string; kind: string }[];
    if (identities.length !== 1 || identities[0]!.kind !== "SERVICE")
      throw new Error("DEV_JIRA_NETWORK_POLICY_CONFLICT");
    const actor = identities[0]!.id;
    const repository = new RuntimeConfigurationRepository();
    let heads = (await manager.query(
      "SELECT current_version,current_hash,state,kind,row_version FROM runtime_configuration_headers WHERE workspace_id=$1 AND configuration_id=$2 FOR UPDATE",
      [devBootstrapWorkspaceId, ref.id],
    )) as {
      current_version: number;
      current_hash: string;
      state: string;
      kind: string;
      row_version: number;
    }[];
    if (gitlab && heads.length === 0) {
      await repository.publish(
        manager,
        {
          schemaVersion: 1,
          workspaceId: devBootstrapWorkspaceId,
          projectIds: [devBootstrapProjectId],
          kind: "NETWORK_POLICY",
          ref: previous.ref,
          document: previous.document,
          publishedBy: actor,
          publishedAt: new Date().toISOString(),
          validUntil,
          correlationId: randomUUID(),
        },
        0,
      );
      const correlation = randomUUID();
      await manager.query(
        "INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes) VALUES($1,$2,NULL,clock_timestamp(),$3,'runtime-config.bootstrap','SUCCEEDED','DEV_BOOTSTRAP',$4,$4,NULL,'INTERNAL',$5)",
        [randomUUID(), devBootstrapWorkspaceId,
          { kind: "SERVICE", principalId: actor, serviceKey: "dev-runtime-bootstrap" },
          correlation, { kind: "NETWORK_POLICY", ref: previous.ref }],
      );
      heads = (await manager.query(
        "SELECT current_version,current_hash,state,kind,row_version FROM runtime_configuration_headers WHERE workspace_id=$1 AND configuration_id=$2 FOR UPDATE",
        [devBootstrapWorkspaceId, ref.id],
      )) as typeof heads;
    }
    const head = heads[0];
    if (heads.length !== 1 || !head || head.state !== "PUBLISHED" || head.kind !== "NETWORK_POLICY")
      throw new Error("DEV_JIRA_NETWORK_POLICY_CONFLICT");
    if (mattermost && !gitlab) {
      const alternate = generateDevNetworkDeadlinePolicy(env, false, false);
      const prior = (await manager.query(
        "SELECT content_hash FROM runtime_configuration_revisions WHERE workspace_id=$1 AND configuration_id=$2 AND version=$3",
        [devBootstrapWorkspaceId, ref.id, alternate.ref.version],
      )) as { content_hash: string }[];
      if (prior.length === 1 && prior[0]!.content_hash === alternate.ref.contentHash)
        previous = alternate;
    }
    const previousRows = (await manager.query(
      `SELECT r.semantic_body,r.publication_hash,r.content_hash,r.kind,r.published_by,r.valid_until,
      array_agg(p.project_id::text ORDER BY p.project_id::text) AS project_ids
      FROM runtime_configuration_revisions r JOIN runtime_configuration_projects p
      ON (p.workspace_id,p.configuration_id,p.version)=(r.workspace_id,r.configuration_id,r.version)
      WHERE r.workspace_id=$1 AND r.configuration_id=$2 AND r.version=$3
      GROUP BY r.workspace_id,r.configuration_id,r.version`,
      [devBootstrapWorkspaceId, ref.id, previous.ref.version],
    )) as {
      semantic_body: {
        document: unknown;
        ref: unknown;
        projectIds: unknown;
        publishedBy: string;
        validUntil: string;
        schemaVersion: number;
        workspaceId: string;
        kind: string;
      };
      publication_hash: string;
      content_hash: string;
      kind: string;
      published_by: string;
      valid_until: Date;
      project_ids: string[];
    }[];
    const old = previousRows[0];
    if (
      previousRows.length !== 1 ||
      !old ||
      old.kind !== "NETWORK_POLICY" ||
      old.semantic_body.schemaVersion !== 1 ||
      old.semantic_body.workspaceId !== devBootstrapWorkspaceId ||
      old.semantic_body.kind !== "NETWORK_POLICY" ||
      old.content_hash !== previous.ref.contentHash ||
      old.published_by !== actor ||
      old.semantic_body.publishedBy !== actor ||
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
      throw new Error("DEV_JIRA_NETWORK_POLICY_CONFLICT");
    const scope = { workspaceId: devBootstrapWorkspaceId, projectId: devBootstrapProjectId };
    if (head.current_version === ref.version) {
      if (head.current_hash !== ref.contentHash)
        throw new Error("DEV_JIRA_NETWORK_POLICY_CONFLICT");
      const current = await repository.current(manager, scope, ref, "NETWORK_POLICY");
      if (
        current.publishedBy !== actor ||
        current.validUntil !== validUntil ||
        current.projectIds.length !== 1 ||
        current.projectIds[0] !== devBootstrapProjectId ||
        pilotContentHash(current.document) !== ref.contentHash
      )
        throw new Error("DEV_JIRA_NETWORK_POLICY_CONFLICT");
      return ref;
    }
    if (
      head.current_version !== previous.ref.version ||
      head.current_hash !== previous.ref.contentHash
    )
      throw new Error("DEV_JIRA_NETWORK_POLICY_CONFLICT");
    await repository.current(manager, scope, previous.ref, "NETWORK_POLICY");
    await repository.publish(
      manager,
      {
        schemaVersion: 1,
        workspaceId: devBootstrapWorkspaceId,
        projectIds: [devBootstrapProjectId],
        kind: "NETWORK_POLICY",
        ref,
        document,
        publishedBy: actor,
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
        { kind: "SERVICE", principalId: actor, serviceKey: "dev-runtime-bootstrap" },
        correlation,
        { kind: "NETWORK_POLICY", ref },
      ],
    );
    return ref;
  });
}
