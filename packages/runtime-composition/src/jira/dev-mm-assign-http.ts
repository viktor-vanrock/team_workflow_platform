import { restrictDevMmAssignTransport } from "./dev-mm-assign-transport.ts";

export function createDevMmAssignHttp(input: { endpoint: string; transport: typeof fetch }) {
  if (input.endpoint !== "https://tasks.sberdevices.ru") throw new Error("DEV_MM_JIRA_ENDPOINT_DENIED");
  const transport = restrictDevMmAssignTransport(input.transport);
  return async (request: { issueKey: string; login: string }): Promise<"ACCEPTED" | "REJECTED" | "AMBIGUOUS"> => {
    if (!request || typeof request !== "object" || Object.keys(request).sort().join(",") !== "issueKey,login" ||
      typeof request.issueKey !== "string" || !/^RNDB2C-[1-9][0-9]{0,15}$/u.test(request.issueKey) ||
      typeof request.login !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(request.login))
      throw new Error("DEV_MM_JIRA_ASSIGN_INPUT_INVALID");
    const url = new URL(`/rest/api/2/issue/${request.issueKey}/assignee`, input.endpoint);
    let response: Response;
    try {
      response = await transport(url, { method: "PUT", redirect: "error", signal: AbortSignal.timeout(10000),
        headers: { "content-type": "application/json" }, body: JSON.stringify({ name: request.login }) });
    } catch {
      return "AMBIGUOUS";
    }
    if (response.ok) return "ACCEPTED";
    if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429)
      return "REJECTED";
    return "AMBIGUOUS";
  };
}

export function createDevMmAssignmentVerifier(input: { endpoint: string; transport: typeof fetch }) {
  if (input.endpoint !== "https://tasks.sberdevices.ru") throw new Error("DEV_MM_JIRA_ENDPOINT_DENIED");
  return async (request: { issueKey: string; login: string }): Promise<boolean> => {
    if (!request || typeof request !== "object" || Object.keys(request).sort().join(",") !== "issueKey,login" ||
      typeof request.issueKey !== "string" || !/^RNDB2C-[1-9][0-9]{0,15}$/u.test(request.issueKey) ||
      typeof request.login !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(request.login))
      throw new Error("DEV_MM_JIRA_ASSIGN_INPUT_INVALID");
    const url = new URL(`/rest/api/2/issue/${request.issueKey}`, input.endpoint);
    url.searchParams.set("fields", "project,labels,assignee");
    try {
      const response = await input.transport(url, { method: "GET", redirect: "error", signal: AbortSignal.timeout(10000) });
      if (!response.ok) return false;
      const raw: unknown = await response.json();
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
      const issue = raw as { key?: unknown; fields?: { project?: { key?: unknown }; labels?: unknown; assignee?: { name?: unknown } | null } };
      return issue.key === request.issueKey && issue.fields?.project?.key === "RNDB2C" &&
        Array.isArray(issue.fields?.labels) && issue.fields.labels.includes("awp") && issue.fields.assignee?.name === request.login;
    } catch {
      return false;
    }
  };
}

export function createDevMmAssignmentReader(input: { endpoint: string; transport: typeof fetch }) {
  if (input.endpoint !== "https://tasks.sberdevices.ru") throw new Error("DEV_MM_JIRA_ENDPOINT_DENIED");
  return async (issueKey: string): Promise<{ issueKey: string; summary: string; assignee: string | null } | null> => {
    if (typeof issueKey !== "string" || !/^RNDB2C-[1-9][0-9]{0,15}$/u.test(issueKey))
      throw new Error("DEV_MM_JIRA_ASSIGN_INPUT_INVALID");
    const url = new URL(`/rest/api/2/issue/${issueKey}`, input.endpoint);
    url.searchParams.set("fields", "project,labels,summary,assignee");
    const response = await input.transport(url, { method: "GET", redirect: "error", signal: AbortSignal.timeout(10000) });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error("DEV_MM_JIRA_ASSIGN_READ_UNAVAILABLE");
    let raw: unknown;
    try { raw = await response.json() as unknown; }
    catch { throw new Error("DEV_MM_JIRA_ASSIGN_READ_INVALID"); }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("DEV_MM_JIRA_ASSIGN_READ_INVALID");
    const issue = raw as { key?: unknown; fields?: { project?: { key?: unknown }; labels?: unknown;
      summary?: unknown; assignee?: unknown } };
    if (issue.key !== issueKey || issue.fields?.project?.key !== "RNDB2C" ||
      !Array.isArray(issue.fields?.labels) || !issue.fields.labels.every((label: unknown) => typeof label === "string"))
      throw new Error("DEV_MM_JIRA_ASSIGN_READ_INVALID");
    if (!issue.fields.labels.includes("awp")) return null;
    if (typeof issue.fields.summary !== "string" || !issue.fields.summary.trim() || issue.fields.summary.length > 1000)
      throw new Error("DEV_MM_JIRA_ASSIGN_READ_INVALID");
    const assignee = issue.fields.assignee;
    if (assignee !== null && (!assignee || typeof assignee !== "object" || Array.isArray(assignee) ||
      typeof (assignee as { name?: unknown }).name !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test((assignee as { name: string }).name)))
      throw new Error("DEV_MM_JIRA_ASSIGN_READ_INVALID");
    return { issueKey, summary: issue.fields.summary, assignee: assignee === null ? null : (assignee as { name: string }).name };
  };
}
