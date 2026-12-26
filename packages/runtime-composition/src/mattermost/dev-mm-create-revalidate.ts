import { isDeepStrictEqual } from "node:util";

import { type DevMmCreatePriority, prepareDevMmJiraCreateFields } from "../jira/dev-mm-create-fields.ts";
import type { prepareDevMmCreateDraft } from "./dev-mm-create-prepare.ts";

type Dependencies = Pick<Parameters<typeof prepareDevMmCreateDraft>[0], "authorize" | "target" | "resolveAssignee">;

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export async function revalidateDevMmCreateDraft(draft: unknown, dependencies: Dependencies): Promise<boolean> {
  const value = object(draft);
  const fields = object(value?.fields);
  const priority = object(fields?.priority);
  if (!value || !fields || typeof fields.summary !== "string" || typeof fields.description !== "string" ||
    (priority ? typeof priority.id !== "string" || typeof value.priorityName !== "string" :
      Object.hasOwn(fields, "priority") || value.priorityName !== null) || typeof value.projectKey !== "string" ||
    !["SELECTED", "NOT_FOUND", "UNASSIGNED"].includes(String(value.assigneeState)) ||
    Object.keys(value).sort().join(",") !== "assigneeName,assigneePrincipalId,assigneeState,fields,priorityName,projectKey")
    return false;
  const authorize = async () => {
    if (!(await dependencies.authorize())) throw new Error("DEV_MM_CREATE_ACCESS_DENIED");
  };
  await authorize();
  const target = await dependencies.target();
  await authorize();
  if (!target || target.projectKey !== value.projectKey || !Array.isArray(target.priorities) ||
    (priority && target.priorities.filter((item: DevMmCreatePriority) => item.id === priority.id && item.name === value.priorityName).length !== 1))
    return false;
  let assignee = null;
  if (value.assigneeState === "SELECTED") {
    if (typeof value.assigneePrincipalId !== "string" || typeof value.assigneeName !== "string" || !value.assigneeName.trim())
      return false;
    const resolved = await dependencies.resolveAssignee(value.assigneePrincipalId);
    await authorize();
    if (resolved.state === "DENIED") throw new Error("DEV_MM_CREATE_ACCESS_DENIED");
    if (resolved.state !== "OK" || resolved.assignee.principalId !== value.assigneePrincipalId) return false;
    assignee = resolved.assignee;
  } else if (value.assigneePrincipalId !== null || value.assigneeName !== null) return false;
  let expected;
  try {
    expected = prepareDevMmJiraCreateFields({ target, priorities: target.priorities,
      summary: fields.summary, description: fields.description, priorityId: priority ? priority.id as string : null, assignee, fixedFields: target.fixedFields });
  } catch {
    return false;
  }
  await authorize();
  return isDeepStrictEqual(fields, expected);
}
