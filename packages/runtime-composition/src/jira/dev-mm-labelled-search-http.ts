import { createDevMmLabelledSearch } from "./dev-mm-labelled-search.ts";

export function createDevMmLabelledSearchHttp(input: {
  endpoint: string;
  transport: typeof fetch;
}): Parameters<typeof createDevMmLabelledSearch>[0]["search"] {
  if (input.endpoint !== "https://tasks.sberdevices.ru")
    throw new Error("DEV_MM_JIRA_ENDPOINT_DENIED");
  return async (query) => {
    if (
      !/^labels = "awp"(?: AND key = "[A-Z][A-Z0-9_]{0,31}-[1-9][0-9]{0,15}")?(?: AND assignee = "[a-z0-9][a-z0-9._-]{0,127}")? ORDER BY key ASC$/iu.test(
        query.jql,
      ) ||
      query.fields !== "summary,status,assignee,labels" ||
      query.maxResults !== 50 ||
      !Number.isSafeInteger(query.startAt) ||
      query.startAt < 0 ||
      query.startAt > 10000
    )
      throw new Error("DEV_MM_JIRA_SEARCH_INPUT_INVALID");
    const url = new URL("/rest/api/2/search", input.endpoint);
    url.searchParams.set("jql", query.jql);
    url.searchParams.set("fields", query.fields);
    url.searchParams.set("startAt", String(query.startAt));
    url.searchParams.set("maxResults", String(query.maxResults));
    const response = await input.transport(url, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error("DEV_MM_JIRA_SEARCH_UNAVAILABLE");
    try {
      return (await response.json()) as unknown;
    } catch {
      throw new Error("DEV_MM_JIRA_SEARCH_RESPONSE_INVALID");
    }
  };
}
