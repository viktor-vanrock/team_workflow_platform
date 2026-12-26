import type { JsonValue } from "@awp/platform-contracts";

import { type DevMmCreateAssignee, type DevMmCreatePriority, prepareDevMmJiraCreateFields } from "../jira/dev-mm-create-fields.ts";
import type { DevMmCreateAssigneeCandidate } from "./dev-mm-create-assignee.ts";

export async function prepareDevMmCreateDraft(input: {
  summary: string;
  description: string;
  priorityId: string | null;
  assigneeQuery: string | null;
  authorize: () => Promise<boolean>;
  target: () => Promise<{ projectId: string; projectKey: string; issueTypeId: string; requiredLabel: string;
    fixedFields: Readonly<Record<string, JsonValue>>; priorities: readonly DevMmCreatePriority[] }>;
  findAssignees: (query: string) => Promise<{ state: "DENIED" | "TOO_MANY" } |
    { state: "OK"; candidates: readonly DevMmCreateAssigneeCandidate[] }>;
  resolveAssignee: (principalId: string) => Promise<{ state: "DENIED" | "NOT_FOUND" | "UNBOUND" } |
    { state: "OK"; assignee: DevMmCreateAssignee }>;
}) {
  if (input.assigneeQuery !== null && (typeof input.assigneeQuery !== "string" ||
    input.assigneeQuery.trim().length < 2 || input.assigneeQuery.length > 128 || /[\p{Cc}\p{Cf}]/u.test(input.assigneeQuery)))
    throw new Error("DEV_MM_CREATE_ASSIGNEE_INPUT_INVALID");
  const authorize = async () => {
    if (!(await input.authorize())) throw new Error("DEV_MM_CREATE_ACCESS_DENIED");
  };
  await authorize();
  const target = await input.target();
  await authorize();
  if (!target || typeof target.projectKey !== "string" || !/^[A-Z][A-Z0-9_]{0,31}$/u.test(target.projectKey))
    throw new Error("DEV_MM_CREATE_TARGET_INVALID");
  let assignee: DevMmCreateAssignee | null = null;
  let assigneeState: "SELECTED" | "NOT_FOUND" | "UNASSIGNED" = "UNASSIGNED";
  let assigneeName: string | null = null;
  if (input.assigneeQuery !== null) {
    const found = await input.findAssignees(input.assigneeQuery.trim());
    await authorize();
    if (found.state === "DENIED") throw new Error("DEV_MM_CREATE_ACCESS_DENIED");
    if (found.state === "TOO_MANY") return { state: "AMBIGUOUS" as const };
    if (found.state !== "OK") throw new Error("DEV_MM_CREATE_ASSIGNEE_INVALID");
    if (found.candidates.length > 1) return { state: "AMBIGUOUS" as const, candidates: found.candidates };
    if (!found.candidates.length) assigneeState = "NOT_FOUND";
    else {
      const candidate = found.candidates[0]!;
      const resolved = await input.resolveAssignee(candidate.principalId);
      await authorize();
      if (resolved.state === "DENIED") throw new Error("DEV_MM_CREATE_ACCESS_DENIED");
      if (resolved.state === "NOT_FOUND") return { state: "ASSIGNEE_CHANGED" as const };
      if (resolved.state === "UNBOUND") return { state: "ASSIGNEE_UNBOUND" as const, candidate };
      if (resolved.state !== "OK") throw new Error("DEV_MM_CREATE_ASSIGNEE_INVALID");
      if (resolved.assignee.principalId !== candidate.principalId) throw new Error("DEV_MM_CREATE_ASSIGNEE_INVALID");
      assignee = resolved.assignee;
      assigneeState = "SELECTED";
      assigneeName = candidate.displayName;
    }
  }
  const fields = prepareDevMmJiraCreateFields({ target, priorities: target.priorities,
    summary: input.summary, description: input.description, priorityId: input.priorityId, assignee,
    fixedFields: target.fixedFields });
  const priority = target.priorities.find((item) => item.id === input.priorityId);
  await authorize();
  return { state: "READY" as const, draft: { projectKey: target.projectKey, fields,
    priorityName: priority?.name ?? null, assigneeName, assigneePrincipalId: assignee?.principalId ?? null, assigneeState } };
}
