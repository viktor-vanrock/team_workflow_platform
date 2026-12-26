import type { JsonValue } from "@awp/platform-contracts";

export type DevMmCreatePriority = Readonly<{ id: string; name: string }>;

export type DevMmCreateAssignee = Readonly<{
  principalId: string;
  jiraLogin: string;
}>;

export type DevMmCreateFields = Readonly<{
  [field: string]: unknown;
  project: Readonly<{ id: string }>;
  issuetype: Readonly<{ id: string }>;
  summary: string;
  description: string;
  priority?: Readonly<{ id: string }>;
  assignee: Readonly<{ name: string }> | null;
  labels: readonly string[];
}>;

export function prepareDevMmJiraCreateFields(input: {
  target: Readonly<{ projectId: string; issueTypeId: string; requiredLabel: string }>;
  priorities: readonly DevMmCreatePriority[];
  summary: string;
  description: string;
  priorityId: string | null;
  assignee: DevMmCreateAssignee | null;
  fixedFields?: Readonly<Record<string, JsonValue>>;
}): DevMmCreateFields {
  const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
  if (
    !input.target ||
    typeof input.target.projectId !== "string" ||
    !identifier.test(input.target.projectId) ||
    typeof input.target.issueTypeId !== "string" ||
    !identifier.test(input.target.issueTypeId) ||
    typeof input.target.requiredLabel !== "string" ||
    !identifier.test(input.target.requiredLabel) ||
    typeof input.summary !== "string" ||
    !input.summary.trim() ||
    Array.from(input.summary).length > 255 ||
    typeof input.description !== "string" ||
    !input.description.trim() ||
    input.description.length > 32000 ||
    (input.priorityId !== null && (typeof input.priorityId !== "string" || !identifier.test(input.priorityId))) ||
    !Array.isArray(input.priorities as unknown) ||
    input.priorities.some((priority) =>
      !priority || typeof priority.id !== "string" || !identifier.test(priority.id) ||
      typeof priority.name !== "string" || !priority.name.trim(),
    ) ||
    (input.priorityId !== null && input.priorities.filter((priority) => priority.id === input.priorityId).length !== 1) ||
    (input.assignee !== null &&
      (!input.assignee ||
        typeof input.assignee.principalId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(input.assignee.principalId) ||
        typeof input.assignee.jiraLogin !== "string" ||
        !identifier.test(input.assignee.jiraLogin)))
  )
    throw new Error("DEV_MM_JIRA_CREATE_FIELDS_INVALID");
  const fixedFields = input.fixedFields ?? {};
  if (!fixedFields || typeof fixedFields !== "object" || Array.isArray(fixedFields) ||
    Object.keys(fixedFields).length > 32 ||
    Object.keys(fixedFields).some((field) => !/^customfield_[1-9][0-9]*$/u.test(field)))
    throw new Error("DEV_MM_JIRA_CREATE_FIELDS_INVALID");
  let fixedJson: string;
  try { fixedJson = JSON.stringify(fixedFields); }
  catch { throw new Error("DEV_MM_JIRA_CREATE_FIELDS_INVALID"); }
  if (Buffer.byteLength(fixedJson, "utf8") > 8192)
    throw new Error("DEV_MM_JIRA_CREATE_FIELDS_INVALID");
  const fixedCopy = JSON.parse(fixedJson) as Record<string, JsonValue>;
  return Object.freeze({
    ...fixedCopy,
    project: Object.freeze({ id: input.target.projectId }),
    issuetype: Object.freeze({ id: input.target.issueTypeId }),
    summary: input.summary.trim(),
    description: input.description.trim(),
    ...(input.priorityId === null ? {} : { priority: Object.freeze({ id: input.priorityId }) }),
    assignee: input.assignee ? Object.freeze({ name: input.assignee.jiraLogin }) : null,
    labels: Object.freeze([input.target.requiredLabel]),
  });
}

