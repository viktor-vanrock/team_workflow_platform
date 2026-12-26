import type { JsonValue } from "@awp/platform-contracts";

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("DEV_MM_JIRA_CREATE_TARGET_INVALID");
  return value as Record<string, unknown>;
}

export function readDevMmCreateTarget(input: {
  profile: unknown;
  mapping: unknown;
}) {
  const profile = object(object(input.profile).profileConfiguration);
  const config = object(profile.value);
  const project = object(config.project);
  const issueType = object(config.issueType);
  const mapping = object(object(object(input.mapping).mapping).value);
  const allowlist = mapping.outputFieldAllowlist;
  const fixedFields = mapping.requestCreateFixedFields === undefined ? {} : object(mapping.requestCreateFixedFields);
  const labels = fixedFields.labels;
  const requiredLabel: unknown = Array.isArray(labels) && labels.length === 1 ? labels[0] : undefined;
  const customFields = Object.fromEntries(Object.entries(fixedFields).filter(([field]) => field !== "labels"));
  const id = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
  if (typeof project.id !== "string" || !id.test(project.id) ||
    typeof project.name !== "string" || !/^[A-Z][A-Z0-9_]{0,31}$/u.test(project.name) ||
    config.markerProjectKey !== project.name || typeof issueType.id !== "string" || !id.test(issueType.id) ||
    typeof requiredLabel !== "string" || !id.test(requiredLabel) ||
    !Array.isArray(allowlist) || allowlist.some((field) => typeof field !== "string") ||
    ["summary", "description", "priority", "assignee", "labels"].some((field) => !allowlist.includes(field)) ||
    Object.keys(fixedFields).length > 32 || Object.keys(customFields).some((field) =>
      !/^customfield_[1-9][0-9]*$/u.test(field) || !allowlist.includes(field)))
    throw new Error("DEV_MM_JIRA_CREATE_TARGET_INVALID");
  let json: string;
  try { json = JSON.stringify(customFields); }
  catch { throw new Error("DEV_MM_JIRA_CREATE_TARGET_INVALID"); }
  if (Buffer.byteLength(json, "utf8") > 8192) throw new Error("DEV_MM_JIRA_CREATE_TARGET_INVALID");
  return {
    projectId: project.id, projectKey: project.name, issueTypeId: issueType.id,
    requiredLabel, fixedFields: JSON.parse(json) as Record<string, JsonValue>,
  };
}
