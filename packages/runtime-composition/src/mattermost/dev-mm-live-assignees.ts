import type { DataSource, EntityManager } from "typeorm";

import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import { currentDevMmPollReadAuthority } from "./dev-mm-poll-read-authority.ts";

export type DevMmLiveTask = {
  binding_id: string;
  connection_id: string;
  external_entity_id: string;
  classification: string;
  external_key: string | null;
  title: string | null;
  status: string | null;
};

async function loadTasks(
  manager: EntityManager,
  input: { env: Readonly<Record<string, string | undefined>>; authorId: string; principalId: string },
): Promise<DevMmLiveTask[] | null> {
  const authority = await currentDevMmPollReadAuthority(manager, input.env, input.authorId);
  if (authority.state !== "ALLOWED" || authority.principalId !== input.principalId) return null;
  const tasks = (await manager.query(
    `SELECT b.id::text AS binding_id,b.connection_header_id AS connection_id,b.external_entity_id,
            w.classification_key AS classification,b.current_external_display_key AS external_key,
            w.title,coalesce(w.normalized_status,w.state) AS status
     FROM operational_bindings b
     JOIN work_items w ON (w.workspace_id,w.project_id,w.id)=(b.workspace_id,b.project_id,b.work_item_id)
     WHERE b.workspace_id=$1 AND b.project_id=$2 AND b.external_entity_type='REQUEST'
       AND b.adapter_family='jira-dc-10-v2' AND w.classification_key IN ('PUBLIC','INTERNAL')
     ORDER BY b.id LIMIT 501`,
    [devQaWorkspaceId, devQaProjectId],
  )) as DevMmLiveTask[];
  const rechecked = await currentDevMmPollReadAuthority(
    manager,
    input.env,
    input.authorId,
    [...new Set(tasks.map((task) => task.classification))],
  );
  return rechecked.state === "ALLOWED" && rechecked.principalId === input.principalId ? tasks : null;
}

export async function readDevMmLiveAssignees(input: {
  source: DataSource;
  env: Readonly<Record<string, string | undefined>>;
  authorId: string;
  principalId: string;
  readIdentity: (target: {
    connectionId: string;
    externalEntityId: string;
  }) => Promise<{ login: string; displayName: string | null } | null>;
  renew?: () => Promise<void>;
}): Promise<
  | { state: "DENIED" | "TOO_MANY" | "CHANGED" | "UNAVAILABLE" }
  | {
      state: "OK";
      assignees: {
        connectionId: string;
        login: string;
        displayName: string;
        tasks: DevMmLiveTask[];
      }[];
    }
> {
  const load = async () => await input.source.transaction((manager) => loadTasks(manager, input));
  const initial = await load();
  if (!initial) return { state: "DENIED" };
  if (initial.length > 500) return { state: "TOO_MANY" };
  const snapshot = JSON.stringify(initial);
  const assignees: { connectionId: string; login: string; displayName: string; tasks: DevMmLiveTask[] }[] = [];
  for (const task of initial) {
    await input.renew?.();
    const before = await load();
    if (!before) return { state: "DENIED" };
    if (JSON.stringify(before) !== snapshot) return { state: "CHANGED" };
    let identity: Awaited<ReturnType<typeof input.readIdentity>>;
    try {
      identity = await input.readIdentity({
        connectionId: task.connection_id,
        externalEntityId: task.external_entity_id,
      });
    } catch {
      return { state: "UNAVAILABLE" };
    }
    const after = await load();
    if (!after) return { state: "DENIED" };
    if (JSON.stringify(after) !== snapshot) return { state: "CHANGED" };
    if (!identity) continue;
    if (
      !/^[a-z0-9][a-z0-9._-]{0,127}$/iu.test(identity.login) ||
      typeof identity.displayName !== "string" ||
      !identity.displayName.trim() ||
      identity.displayName.length > 128 ||
      /[\p{C}@`*_~[\]\\<>!#|]/u.test(identity.displayName)
    )
      return { state: "UNAVAILABLE" };
    const existing = assignees.find(
      (assignee) => assignee.connectionId === task.connection_id && assignee.login === identity.login,
    );
    if (existing) {
      if (existing.displayName !== identity.displayName) return { state: "CHANGED" };
      existing.tasks.push(task);
    } else {
      assignees.push({
        connectionId: task.connection_id,
        login: identity.login,
        displayName: identity.displayName,
        tasks: [task],
      });
    }
  }
  return { state: "OK", assignees };
}
