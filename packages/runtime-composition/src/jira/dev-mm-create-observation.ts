import { isDeepStrictEqual } from "node:util";

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function contains(expected: unknown, actual: unknown): boolean {
  if (Array.isArray(expected)) return Array.isArray(actual) && isDeepStrictEqual(expected, actual);
  const fields = object(expected);
  if (!fields) return isDeepStrictEqual(expected, actual);
  const observed = object(actual);
  return observed !== null && Object.entries(fields).every(([key, value]) =>
    Object.hasOwn(observed, key) && contains(value, observed[key]));
}

export function verifyDevMmCreatedIssue(input: {
  draft: unknown;
  issueKey: string;
  issue: unknown;
}): boolean {
  const draft = object(input.draft);
  const expected = object(draft?.fields);
  const issue = object(input.issue);
  const actual = object(issue?.fields);
  const expectedProject = object(expected?.project);
  const expectedType = object(expected?.issuetype);
  const expectedPriority = object(expected?.priority);
  const actualProject = object(actual?.project);
  const actualType = object(actual?.issuetype);
  const actualPriority = object(actual?.priority);
  const actualLabels = actual?.labels;
  if (!draft || !expected || !issue || !actual || !expectedProject || !expectedType ||
    !actualProject || !actualType || typeof draft.projectKey !== "string" ||
    !/^[A-Z][A-Z0-9_]{0,31}$/u.test(draft.projectKey) ||
    !new RegExp(`^${draft.projectKey}-[1-9][0-9]{0,15}$`, "u").test(input.issueKey) || issue.key !== input.issueKey ||
    typeof expectedProject.id !== "string" || actualProject.id !== expectedProject.id || actualProject.key !== draft.projectKey ||
    typeof expectedType.id !== "string" || actualType.id !== expectedType.id ||
    (Object.hasOwn(expected, "priority") && (!expectedPriority || !actualPriority ||
      typeof expectedPriority.id !== "string" || actualPriority.id !== expectedPriority.id)) ||
    typeof expected.summary !== "string" || actual.summary !== expected.summary ||
    typeof expected.description !== "string" || actual.description !== expected.description ||
    !Array.isArray(expected.labels) || !expected.labels.length || !Array.isArray(actualLabels) ||
    expected.labels.some((label) => typeof label !== "string" || !actualLabels.includes(label))) return false;
  if (expected.assignee === null) {
    if (actual.assignee !== null) return false;
  } else {
    const assignee = object(expected.assignee);
    const observed = object(actual.assignee);
    if (!assignee || typeof assignee.name !== "string" || !observed || observed.name !== assignee.name) return false;
  }
  return Object.keys(expected).filter((field) => /^customfield_[1-9][0-9]*$/u.test(field))
    .every((field) => Object.hasOwn(actual, field) && contains(expected[field], actual[field]));
}
