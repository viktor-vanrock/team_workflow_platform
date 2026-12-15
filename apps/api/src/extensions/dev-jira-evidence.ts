import { ConflictException } from "@nestjs/common";
import type { DataSource } from "typeorm";

import { devQaProjectId, devQaWorkspaceId } from "@awp/runtime-composition";

/** A missing worker probe is pending; existing evidence remains subject to normal admission checks. */
export async function assertDevJiraEvidenceExists(
  source: Pick<DataSource, "query">,
  scope: { workspaceId: string; projectId: string },
  env: NodeJS.ProcessEnv,
): Promise<void> {
  if (
    env.AWP_ENVIRONMENT !== "NON_PROD" ||
    env.AWP_SUPERADMIN_ENVIRONMENT !== "dev" ||
    scope.workspaceId !== devQaWorkspaceId ||
    scope.projectId !== devQaProjectId
  )
    return;
  const rows = (await source.query(
    `SELECT 1 FROM capability_probe_results WHERE workspace_id=$1 AND project_id=$2 AND binding_ref->>'id'=$3 AND logical_role='QA_REQUEST_AUTHORITY' AND capability_key='operational-work-item' AND operation='request.create' LIMIT 1`,
    [scope.workspaceId, scope.projectId, "0f8d6676-95bd-4fc2-bda8-bf6d9f149104"],
  )) as unknown[];
  if (!rows.length)
    throw new ConflictException({
      code: "QA_JIRA_VALIDATION_EVIDENCE_PENDING",
      message: "Проверка Jira ещё не завершена: выполните validate и дождитесь результата worker.",
    });
}
