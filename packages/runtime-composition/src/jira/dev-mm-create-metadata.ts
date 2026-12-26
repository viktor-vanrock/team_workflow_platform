import type { DevMmCreatePriority } from "./dev-mm-create-fields.ts";

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("DEV_MM_JIRA_CREATE_METADATA_INVALID");
  return value as Record<string, unknown>;
}

export function readDevMmCreatePriorities(
  metadata: unknown,
  target: Readonly<{ projectId: string; issueTypeId: string; projectKey?: string }>,
): readonly DevMmCreatePriority[] {
  const projects = record(metadata).projects;
  if (!Array.isArray(projects)) throw new Error("DEV_MM_JIRA_CREATE_METADATA_INVALID");
  const matches = (projects as unknown[]).map(record).filter((project) => project.id === target.projectId);
  if (matches.length !== 1 || !Array.isArray(matches[0]!.issuetypes) ||
    (target.projectKey !== undefined && matches[0]!.key !== target.projectKey))
    throw new Error("DEV_MM_JIRA_CREATE_METADATA_INVALID");
  const types = (matches[0]!.issuetypes as unknown[]).map(record).filter((item) => item.id === target.issueTypeId);
  if (types.length !== 1) throw new Error("DEV_MM_JIRA_CREATE_METADATA_INVALID");
  const fields = record(types[0]!.fields);
  const allowed = record(fields.priority).allowedValues;
  if (!Array.isArray(allowed) || allowed.length === 0 || allowed.length > 1000)
    throw new Error("DEV_MM_JIRA_CREATE_METADATA_INVALID");
  const seen = new Set<string>();
  return Object.freeze((allowed as unknown[]).map((value) => {
    const priority = record(value);
    if (typeof priority.id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(priority.id) ||
      typeof priority.name !== "string" || !priority.name.trim() || priority.name.length > 256 || seen.has(priority.id))
      throw new Error("DEV_MM_JIRA_CREATE_METADATA_INVALID");
    seen.add(priority.id);
    return Object.freeze({ id: priority.id, name: priority.name });
  }));
}
