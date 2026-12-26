import { readDevMmCreatePriorities } from "./dev-mm-create-metadata.ts";

export function createDevMmCreateMetadataHttp(input: {
  endpoint: string;
  transport: typeof fetch;
  target: Readonly<{ projectId: string; projectKey: string; issueTypeId: string }>;
}) {
  if (input.endpoint !== "https://tasks.sberdevices.ru" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(input.target.projectId) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(input.target.issueTypeId) ||
    !/^[A-Z][A-Z0-9_]{0,31}$/u.test(input.target.projectKey))
    throw new Error("DEV_MM_JIRA_CREATE_METADATA_CONFIG_INVALID");
  const target = { ...input.target };
  return async () => {
    const url = new URL("/rest/api/2/issue/createmeta", input.endpoint);
    url.searchParams.set("projectIds", target.projectId);
    url.searchParams.set("issuetypeIds", target.issueTypeId);
    url.searchParams.set("expand", "projects.issuetypes.fields");
    const response = await input.transport(url, {
      method: "GET", redirect: "error", signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error("DEV_MM_JIRA_CREATE_METADATA_UNAVAILABLE");
    let metadata: unknown;
    try { metadata = await response.json() as unknown; }
    catch { throw new Error("DEV_MM_JIRA_CREATE_METADATA_INVALID"); }
    return { projectKey: target.projectKey, priorities: readDevMmCreatePriorities(metadata, target) };
  };
}
