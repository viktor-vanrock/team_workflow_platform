import { verifyDevMmCreatedIssue } from "./dev-mm-create-observation.ts";

export function createDevMmCreatedIssueVerifier(input: { endpoint: string; transport: typeof fetch }) {
  let origin: URL;
  try { origin = new URL(input.endpoint); }
  catch { throw new Error("DEV_MM_CREATE_OBSERVATION_CONFIG_INVALID"); }
  if (origin.protocol !== "https:" || origin.origin !== input.endpoint || origin.username || origin.password)
    throw new Error("DEV_MM_CREATE_OBSERVATION_CONFIG_INVALID");
  return async (draft: Record<string, unknown>, issueKey: string): Promise<boolean> => {
    if (typeof draft.projectKey !== "string" || !/^[A-Z][A-Z0-9_]{0,31}$/u.test(draft.projectKey) ||
      !new RegExp(`^${draft.projectKey}-[1-9][0-9]{0,15}$`, "u").test(issueKey) ||
      !draft.fields || typeof draft.fields !== "object" || Array.isArray(draft.fields)) return false;
    const custom = Object.keys(draft.fields).filter((field) => /^customfield_[1-9][0-9]*$/u.test(field));
    if (custom.length > 32) return false;
    const url = new URL(`/rest/api/2/issue/${encodeURIComponent(issueKey)}`, origin);
    url.searchParams.set("fields", ["project", "issuetype", "priority", "summary", "description", "assignee", "labels", ...custom].join(","));
    const response = await input.transport(url, { method: "GET", redirect: "error", signal: AbortSignal.timeout(10000) });
    if (!response.ok) return false;
    try { return verifyDevMmCreatedIssue({ draft, issueKey, issue: await response.json() as unknown }); }
    catch { return false; }
  };
}
