import type { DataSource, EntityManager } from "typeorm";

import { createDevMmCreateReadSkills, devMmCreateStatusDefinition } from "../hermes/dev-mm-create-skills.ts";
import type { DevMmCreatePriority } from "../jira/dev-mm-create-fields.ts";
import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import { findDevMmCreateAssignees } from "./dev-mm-create-assignee.ts";
import { currentDevMmPollCreateAuthority } from "./dev-mm-poll-read-authority.ts";

export function createDevMmCreateRuntimeSkills(input: {
  source: DataSource;
  env: Readonly<Record<string, string | undefined>>;
  authorId: string;
  principalId: string;
  connectionId: string;
  providerNamespace: string;
  options: () => Promise<{ projectKey: string; priorities: readonly DevMmCreatePriority[] }>;
  renew: () => Promise<void>;
}) {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
  if (!/^[a-z0-9]{26}$/u.test(input.authorId) || !uuid.test(input.principalId) ||
    !uuid.test(input.connectionId) || !/^[a-z0-9][a-z0-9._-]{0,127}$/iu.test(input.providerNamespace))
    throw new Error("DEV_MM_CREATE_RUNTIME_CONFIG_INVALID");
  const authorizeIn = async (manager: EntityManager) => {
    const authority = await currentDevMmPollCreateAuthority(manager, input.env, input.authorId, ["INTERNAL"]);
    return authority.state === "ALLOWED" && authority.principalId === input.principalId;
  };
  const authorize = async () => {
    await input.renew();
    return await input.source.transaction(authorizeIn);
  };
  const readSkills = createDevMmCreateReadSkills({
    authorize,
    options: input.options,
    findAssignees: async (query) => await input.source.transaction(async (manager) =>
      await findDevMmCreateAssignees({ manager, workspaceId: devQaWorkspaceId,
        connectionId: input.connectionId, providerNamespace: input.providerNamespace, query,
        authorize: async () => await authorizeIn(manager) })),
  });
  return [...readSkills, {
    ...devMmCreateStatusDefinition,
    execute: async (args: unknown) => {
      if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length !== 0)
        throw new Error("DEV_MM_CREATE_SKILL_INPUT_INVALID");
      await input.renew();
      return await input.source.transaction(async (manager) => {
        if (!(await authorizeIn(manager))) throw new Error("DEV_MM_CREATE_ACCESS_DENIED");
        const rows = await manager.query(`SELECT state,jira_issue_key FROM dev_mm_create_drafts
          WHERE workspace_id=$1 AND project_id=$2 AND principal_id=$3 AND author_mm_user_id=$4
            AND state IN ('CONFIRMED','DISPATCHING','NOT_SENT','AMBIGUOUS','CREATED')
          ORDER BY created_at DESC,id DESC LIMIT 1`,
        [devQaWorkspaceId, devQaProjectId, input.principalId, input.authorId]) as
          { state: string; jira_issue_key: string | null }[];
        if (!(await authorizeIn(manager))) throw new Error("DEV_MM_CREATE_ACCESS_DENIED");
        if (!rows.length) return { state: "NOT_FOUND" };
        const row = rows[0]!;
        if (row.state === "CREATED") {
          if (typeof row.jira_issue_key !== "string" || !/^RNDB2C-[1-9][0-9]{0,15}$/u.test(row.jira_issue_key))
            throw new Error("DEV_MM_CREATE_STATUS_INVALID");
          return { state: "CREATED", issueKey: row.jira_issue_key };
        }
        if (row.state === "AMBIGUOUS") return { state: "AMBIGUOUS" };
        if (row.state === "NOT_SENT" && row.jira_issue_key === null) return { state: "NOT_SENT" };
        if (row.state === "CONFIRMED" && row.jira_issue_key === null) return { state: "QUEUED" };
        if (row.state === "DISPATCHING" && row.jira_issue_key === null) return { state: "DISPATCHING" };
        throw new Error("DEV_MM_CREATE_STATUS_INVALID");
      });
    },
  }];
}
