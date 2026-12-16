import { type ExactRevisionRef, pilotContentHash, type ProjectScope } from "@awp/platform-core";

import { devPilotScope } from "./dev-pilot-proof.ts";

type QueryPort = { query(sql: string, parameters?: unknown[]): Promise<unknown> };

export async function matchesDevOnboardingPin(
  source: QueryPort,
  scope: ProjectScope,
  pin: ExactRevisionRef,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  if (
    !devPilotScope(scope, env) ||
    !pin ||
    typeof pin.id !== "string" ||
    !Number.isSafeInteger(pin.version) ||
    pin.version < 1 ||
    typeof pin.contentHash !== "string" ||
    !/^sha256:[a-f0-9]{64}$/u.test(pin.contentHash)
  )
    return false;
  const rows = (await source.query(
    `SELECT h.onboarding_id,h.current_version,h.current_stage,h.current_operational_state,
            r.revision_id,r.content_hash,r.semantic_body,
            p.revision_id AS pinned_id,p.version AS pinned_version,p.content_hash AS pinned_hash,p.semantic_body AS pinned_body
       FROM project_onboarding_headers h
       JOIN project_onboarding_revisions r ON (r.workspace_id,r.project_id,r.onboarding_id,r.version)=(h.workspace_id,h.project_id,h.onboarding_id,h.current_version)
       JOIN project_onboarding_revisions p ON (p.workspace_id,p.project_id,p.onboarding_id)=(h.workspace_id,h.project_id,h.onboarding_id)
       WHERE h.workspace_id=$1 AND h.project_id=$2 AND p.revision_id=$3 AND p.version=$4`,
    [scope.workspaceId, scope.projectId, pin.id, pin.version],
  )) as {
    onboarding_id: string;
    current_version: number;
    current_stage: string;
    current_operational_state: string;
    revision_id: string;
    content_hash: string;
    semantic_body: Record<string, unknown>;
    pinned_id: string;
    pinned_version: number;
    pinned_hash: string;
    pinned_body: Record<string, unknown>;
  }[];
  if (rows.length !== 1) return false;
  const row = rows[0]!;
  const valid = (
    body: Record<string, unknown>,
    hash: string,
    revisionId: string,
    version: number,
  ) => {
    if (!body || typeof body !== "object") return false;
    const { contentHash, ...rest } = body;
    return (
      contentHash === hash &&
      pilotContentHash(rest) === hash &&
      body.workspaceId === scope.workspaceId &&
      body.projectId === scope.projectId &&
      body.onboardingId === row.onboarding_id &&
      body.revisionId === revisionId &&
      body.version === version
    );
  };
  return (
    row.current_operational_state === "ACTIVE" &&
    row.current_version >= pin.version &&
    row.pinned_id === pin.id &&
    row.pinned_version === pin.version &&
    row.pinned_hash === pin.contentHash &&
    valid(row.pinned_body, row.pinned_hash, row.pinned_id, row.pinned_version) &&
    valid(row.semantic_body, row.content_hash, row.revision_id, row.current_version) &&
    row.semantic_body.stage === row.current_stage &&
    row.semantic_body.operationalState === row.current_operational_state
  );
}
