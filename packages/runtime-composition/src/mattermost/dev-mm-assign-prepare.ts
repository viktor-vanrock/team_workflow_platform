import type { DevMmCreateAssignee } from "../jira/dev-mm-create-fields.ts";
import { type DevMmAssignSnapshot,renderDevMmAssignPreview } from "./dev-mm-assign-draft-store.ts";
import type { DevMmCreateAssigneeCandidate } from "./dev-mm-create-assignee.ts";

type Dependencies = Readonly<{
  authorize: () => Promise<boolean>;
  readIssue: (
    issueKey: string,
  ) => Promise<{ issueKey: string; summary: string; assignee: string | null } | null>;
  findAssignees: (
    query: string,
  ) => Promise<
    | { state: "DENIED" }
    | { state: "TOO_MANY" }
    | { state: "OK"; candidates: readonly DevMmCreateAssigneeCandidate[] }
  >;
  resolveAssignee: (
    principalId: string,
  ) => Promise<
    { state: "DENIED" | "NOT_FOUND" | "UNBOUND" } | { state: "OK"; assignee: DevMmCreateAssignee }
  >;
}>;

export async function prepareDevMmAssignDraft(
  input: Dependencies & { issueKey: string; assigneeQuery: string },
) {
  if (
    typeof input.issueKey !== "string" ||
    !/^RNDB2C-[1-9][0-9]{0,15}$/u.test(input.issueKey) ||
    typeof input.assigneeQuery !== "string" ||
    input.assigneeQuery.trim().length < 2 ||
    input.assigneeQuery.length > 128 ||
    /[\p{Cc}\p{Cf}]/u.test(input.assigneeQuery)
  )
    throw new Error("DEV_MM_ASSIGN_INPUT_INVALID");
  const allowed = async () => {
    if (!(await input.authorize())) throw new Error("DEV_MM_ASSIGN_ACCESS_DENIED");
  };
  await allowed();
  const issue = await input.readIssue(input.issueKey);
  await allowed();
  if (!issue) return { state: "ISSUE_NOT_FOUND" as const };
  if (issue.issueKey !== input.issueKey) throw new Error("DEV_MM_ASSIGN_ISSUE_INVALID");
  const found = await input.findAssignees(input.assigneeQuery.trim());
  await allowed();
  if (found.state === "DENIED") throw new Error("DEV_MM_ASSIGN_ACCESS_DENIED");
  if (found.state === "TOO_MANY") return { state: "AMBIGUOUS" as const };
  if (found.candidates.length > 1)
    return { state: "AMBIGUOUS" as const, candidates: found.candidates };
  if (!found.candidates.length) return { state: "ASSIGNEE_NOT_FOUND" as const };
  const candidate = found.candidates[0]!;
  const resolved = await input.resolveAssignee(candidate.principalId);
  await allowed();
  if (resolved.state === "DENIED") throw new Error("DEV_MM_ASSIGN_ACCESS_DENIED");
  if (resolved.state !== "OK") return { state: "ASSIGNEE_UNAVAILABLE" as const };
  if (resolved.assignee.principalId !== candidate.principalId)
    throw new Error("DEV_MM_ASSIGN_ASSIGNEE_INVALID");
  if (issue.assignee === resolved.assignee.jiraLogin) return { state: "ALREADY_ASSIGNED" as const };
  const snapshot: DevMmAssignSnapshot = {
    issueKey: issue.issueKey,
    summary: issue.summary,
    previousAssignee: issue.assignee,
    nextPrincipalId: candidate.principalId,
    nextAssignee: resolved.assignee.jiraLogin,
  };
  renderDevMmAssignPreview(snapshot);
  if (!(await revalidateDevMmAssignDraft(snapshot, input))) return { state: "CHANGED" as const };
  return { state: "READY" as const, snapshot };
}

export async function revalidateDevMmAssignDraft(
  snapshot: DevMmAssignSnapshot,
  dependencies: Dependencies,
) {
  try {
    renderDevMmAssignPreview(snapshot);
  } catch {
    return false;
  }
  const allowed = async () => {
    if (!(await dependencies.authorize())) throw new Error("DEV_MM_ASSIGN_ACCESS_DENIED");
  };
  await allowed();
  const issue = await dependencies.readIssue(snapshot.issueKey);
  await allowed();
  if (
    !issue ||
    issue.issueKey !== snapshot.issueKey ||
    issue.summary !== snapshot.summary ||
    issue.assignee !== snapshot.previousAssignee
  )
    return false;
  const resolved = await dependencies.resolveAssignee(snapshot.nextPrincipalId);
  await allowed();
  if (resolved.state === "DENIED") throw new Error("DEV_MM_ASSIGN_ACCESS_DENIED");
  return (
    resolved.state === "OK" &&
    resolved.assignee.principalId === snapshot.nextPrincipalId &&
    resolved.assignee.jiraLogin === snapshot.nextAssignee
  );
}
