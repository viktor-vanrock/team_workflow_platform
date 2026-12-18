import { randomUUID } from "node:crypto";

import type { DataSource } from "typeorm";

import { pilotContentHash } from "../../packages/platform-core/src/index.ts";
import { RuntimeConfigurationRepository } from "../../packages/platform-persistence-typeorm/src/index.ts";
import { devBootstrapProjectId, devBootstrapWorkspaceId } from "./dev-bootstrap-policies.mts";
import { parseDevBootstrapRowVersion } from "./dev-bootstrap-row-version.mts";
import { generateDevGitLabNetworkPolicy } from "./dev-gitlab-network-bootstrap.mts";
import { generateDevJiraNetworkPolicy } from "./dev-jira-network-bootstrap.mts";
import { generateDevMattermostNetworkPolicy } from "./dev-mattermost-network-bootstrap.mts";

export const networkDeadlineDiagnosticCodes = [
  "NETWORK_DEADLINE_GENERATOR",
  "NETWORK_DEADLINE_VALIDITY_INVALID",
  "NETWORK_DEADLINE_VALIDITY_TOO_SOON",
  "NETWORK_DEADLINE_IDENTITY",
  "NETWORK_DEADLINE_HEAD_MISMATCH",
  "NETWORK_DEADLINE_PREV_MISSING",
  "NETWORK_DEADLINE_PREV_REF",
  "NETWORK_DEADLINE_PREV_HASH",
  "NETWORK_DEADLINE_PREV_PUBLISHER",
  "NETWORK_DEADLINE_PREV_VALIDITY",
  "NETWORK_DEADLINE_SCOPE",
  "NETWORK_DEADLINE_CURRENT_HASH",
  "NETWORK_DEADLINE_CURRENT_PUBLISHER",
  "NETWORK_DEADLINE_CURRENT_VALIDITY",
  "NETWORK_DEADLINE_VALIDATOR",
  "NETWORK_DEADLINE_REPOSITORY",
  "NETWORK_DEADLINE_REPOSITORY_ROW_VERSION",
  "NETWORK_DEADLINE_ROW_VERSION_INVALID",
  "NETWORK_DEADLINE_DATABASE",
] as const;
type NetworkDeadlineDiagnosticCode = (typeof networkDeadlineDiagnosticCodes)[number];
const diagnostics = new WeakMap<Error, NetworkDeadlineDiagnosticCode>();

export function networkDeadlineDiagnosticCode(
  error: unknown,
): NetworkDeadlineDiagnosticCode | undefined {
  return error instanceof Error ? diagnostics.get(error) : undefined;
}

function annotate(error: unknown, code: NetworkDeadlineDiagnosticCode): void {
  if (error instanceof Error && !diagnostics.has(error)) diagnostics.set(error, code);
}

function conflict(code: NetworkDeadlineDiagnosticCode): never {
  const error = new Error("DEV_JIRA_NETWORK_POLICY_CONFLICT");
  annotate(error, code);
  throw error;
}

async function repositoryStep<T>(action: () => Promise<T>, rowVersion?: unknown): Promise<T> {
  try {
    return await action();
  } catch (error) {
    const invalid = error instanceof Error && error.message === "RUNTIME_CONFIGURATION_INVALID";
    annotate(
      error,
      invalid && rowVersion !== undefined && !Number.isSafeInteger(rowVersion)
        ? "NETWORK_DEADLINE_REPOSITORY_ROW_VERSION"
        : invalid
          ? "NETWORK_DEADLINE_VALIDATOR"
          : "NETWORK_DEADLINE_REPOSITORY",
    );
    throw error;
  }
}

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

function generateWithDiagnostics(
  env: NodeJS.ProcessEnv,
  mattermost: boolean,
  gitlab: boolean,
) {
  try {
    return generateDevNetworkDeadlinePolicy(env, mattermost, gitlab);
  } catch (error) {
    annotate(
      error,
      error instanceof Error && error.message === "DEV_RUNTIME_BOOTSTRAP_NETWORK_EXPIRY_TOO_SOON"
        ? "NETWORK_DEADLINE_VALIDITY_TOO_SOON"
        : error instanceof Error && error.message === "DEV_RUNTIME_BOOTSTRAP_NETWORK_EXPIRY_INVALID"
          ? "NETWORK_DEADLINE_VALIDITY_INVALID"
          : "NETWORK_DEADLINE_GENERATOR",
    );
    throw error;
  }
}

export async function publishDevNetworkDeadlinePolicy(
  source: DataSource,
  env: NodeJS.ProcessEnv,
  mattermost: boolean,
  gitlab: boolean,
) {
  const generated = generateWithDiagnostics(env, mattermost, gitlab);
  const { previous: originalPrevious, document, ref, validUntil } = generated;
  let previous = originalPrevious;
  try {
    return await source.transaction("SERIALIZABLE", async (manager) => {
      await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        `dev-jira-network:${devBootstrapWorkspaceId}`,
      ]);
      const identities = (await manager.query(
        "SELECT id,kind FROM identities WHERE issuer='urn:awp:bootstrap' AND subject='dev-runtime-configuration' FOR SHARE",
      )) as { id: string; kind: string }[];
      if (identities.length !== 1 || identities[0]!.kind !== "SERVICE")
        conflict("NETWORK_DEADLINE_IDENTITY");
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
        row_version: string | number;
      }[];
      if (gitlab && heads.length === 0) {
        await repositoryStep(() =>
          repository.publish(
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
          ),
        );
        const correlation = randomUUID();
        await manager.query(
          "INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes) VALUES($1,$2,NULL,clock_timestamp(),$3,'runtime-config.bootstrap','SUCCEEDED','DEV_BOOTSTRAP',$4,$4,NULL,'INTERNAL',$5)",
          [
            randomUUID(),
            devBootstrapWorkspaceId,
            { kind: "SERVICE", principalId: actor, serviceKey: "dev-runtime-bootstrap" },
            correlation,
            { kind: "NETWORK_POLICY", ref: previous.ref },
          ],
        );
        heads = (await manager.query(
          "SELECT current_version,current_hash,state,kind,row_version FROM runtime_configuration_headers WHERE workspace_id=$1 AND configuration_id=$2 FOR UPDATE",
          [devBootstrapWorkspaceId, ref.id],
        )) as typeof heads;
      }
      const head = heads[0];
      if (
        heads.length !== 1 ||
        !head ||
        head.state !== "PUBLISHED" ||
        head.kind !== "NETWORK_POLICY"
      )
        conflict("NETWORK_DEADLINE_HEAD_MISMATCH");
      if (mattermost && !gitlab) {
        const alternate = generateWithDiagnostics(env, false, false);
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
      if (previousRows.length !== 1 || !old) conflict("NETWORK_DEADLINE_PREV_MISSING");
      if (
        old.kind !== "NETWORK_POLICY" ||
        old.semantic_body.schemaVersion !== 1 ||
        old.semantic_body.workspaceId !== devBootstrapWorkspaceId ||
        old.semantic_body.kind !== "NETWORK_POLICY"
      )
        conflict("NETWORK_DEADLINE_PREV_REF");
      if (old.content_hash !== previous.ref.contentHash) conflict("NETWORK_DEADLINE_PREV_HASH");
      if (old.published_by !== actor || old.semantic_body.publishedBy !== actor)
        conflict("NETWORK_DEADLINE_PREV_PUBLISHER");
      if (
        old.semantic_body.validUntil !== validUntil ||
        new Date(old.valid_until).getTime() !== Date.parse(validUntil)
      )
        conflict("NETWORK_DEADLINE_PREV_VALIDITY");
      if (
        pilotContentHash(old.semantic_body) !== old.publication_hash ||
        pilotContentHash(old.semantic_body.document) !== previous.ref.contentHash
      )
        conflict("NETWORK_DEADLINE_PREV_HASH");
      if (pilotContentHash(old.semantic_body.ref) !== pilotContentHash(previous.ref))
        conflict("NETWORK_DEADLINE_PREV_REF");
      if (
        pilotContentHash(old.semantic_body.projectIds) !==
          pilotContentHash([devBootstrapProjectId]) ||
        old.project_ids.length !== 1 ||
        old.project_ids[0] !== devBootstrapProjectId
      )
        conflict("NETWORK_DEADLINE_SCOPE");
      const scope = { workspaceId: devBootstrapWorkspaceId, projectId: devBootstrapProjectId };
      if (head.current_version === ref.version) {
        if (head.current_hash !== ref.contentHash) conflict("NETWORK_DEADLINE_HEAD_MISMATCH");
        const current = await repositoryStep(() =>
          repository.current(manager, scope, ref, "NETWORK_POLICY"),
        );
        if (current.publishedBy !== actor) conflict("NETWORK_DEADLINE_CURRENT_PUBLISHER");
        if (current.validUntil !== validUntil) conflict("NETWORK_DEADLINE_CURRENT_VALIDITY");
        if (current.projectIds.length !== 1 || current.projectIds[0] !== devBootstrapProjectId)
          conflict("NETWORK_DEADLINE_SCOPE");
        if (pilotContentHash(current.document) !== ref.contentHash)
          conflict("NETWORK_DEADLINE_CURRENT_HASH");
        return ref;
      }
      if (
        head.current_version !== previous.ref.version ||
        head.current_hash !== previous.ref.contentHash
      )
        conflict("NETWORK_DEADLINE_HEAD_MISMATCH");
      await repositoryStep(() =>
        repository.current(manager, scope, previous.ref, "NETWORK_POLICY"),
      );
      let rowVersion: number;
      try {
        rowVersion = parseDevBootstrapRowVersion(
          head.row_version,
          "NETWORK_DEADLINE_ROW_VERSION_INVALID",
        );
      } catch (error) {
        annotate(error, "NETWORK_DEADLINE_ROW_VERSION_INVALID");
        throw error;
      }
      await repositoryStep(
        () =>
          repository.publish(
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
            rowVersion,
          ),
        rowVersion,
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
  } catch (error) {
    annotate(error, "NETWORK_DEADLINE_DATABASE");
    throw error;
  }
}
