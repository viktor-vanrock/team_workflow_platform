import { expect, it, vi } from "vitest";

type Helpers = {
  diagnosticEnvironment: (environment: Record<string, string>, read?: (path: string, encoding: string) => string) => Record<string, string>;
  readOnlyJiraTransport: (transport: typeof fetch, draftId: string, limit?: number) => typeof fetch;
  summarizeLookups: (items: unknown[], lookup: (item: unknown) => Promise<unknown>) => Promise<unknown>;
};

const path: string = "../../../tools/deploy/diag-jira-search.mjs";
const helpers = (await import(path)) as Helpers;

it("reproduces the worker database environment without exposing credentials", () => {
  const read = vi.fn(() => "postgres://private\n");
  const env = { AWP_WORKSPACE_DATABASE_URL_FILE: "/vault/secrets/database_url" };
  expect(helpers.diagnosticEnvironment(env, read).AWP_DATABASE_URL).toBe("postgres://private");
  expect(read).toHaveBeenCalledWith("/vault/secrets/database_url", "utf8");
  expect(env).not.toHaveProperty("AWP_DATABASE_URL");
  expect(() => helpers.diagnosticEnvironment({ AWP_WORKSPACE_DATABASE_URL_FILE: "/other" }, read)).toThrow("JIRA_DIAGNOSTIC_DATABASE_DENIED");
  expect(helpers.diagnosticEnvironment({ AWP_DATABASE_URL: "configured" }, read).AWP_DATABASE_URL).toBe("configured");
});

it("allows only bounded Jira GET requests on the fixed endpoints", async () => {
  const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response());
  const draft = "11111111-1111-1111-1111-111111111111";
  const limited = helpers.readOnlyJiraTransport(transport, draft, 1);
  await limited(new URL("https://tasks.sberdevices.ru/rest/api/2/project/RNDB2C"));
  await expect(limited("https://tasks.sberdevices.ru/rest/api/2/project/RNDB2C")).rejects.toThrow();
  await expect(helpers.readOnlyJiraTransport(transport, draft)("https://tasks.sberdevices.ru/rest/api/2/issue", { method: "POST" })).rejects.toThrow();
  await expect(helpers.readOnlyJiraTransport(transport, draft)("https://example.org/rest/api/2/search")).rejects.toThrow();
  await expect(helpers.readOnlyJiraTransport(transport, draft)("https://tasks.sberdevices.ru/rest/api/2/search", { body: "private" })).rejects.toThrow();
  await expect(helpers.readOnlyJiraTransport(transport, draft)(new Request("https://tasks.sberdevices.ru/rest/api/2/search", { method: "POST" }))).rejects.toThrow();
  await expect(helpers.readOnlyJiraTransport(transport, draft)("https://tasks.sberdevices.ru/rest/api/2/search?jql=project%3DOTHER")).rejects.toThrow();
  expect(transport).toHaveBeenCalledTimes(1);
});

it("allows only the exact demo project and draft search", async () => {
  const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response());
  const draft = "11111111-1111-1111-1111-111111111111";
  const url = new URL("https://tasks.sberdevices.ru/rest/api/2/search");
  url.search = new URLSearchParams({ jql: `project = "RNDB2C" AND labels = "awp-${draft}" AND labels = "awp-p-014a1180-bd9d-4904-9b77-91e917967aaa"`, fields: "id", maxResults: "2", startAt: "0" }).toString();
  await helpers.readOnlyJiraTransport(transport, draft)(url);
  expect(transport).toHaveBeenCalledTimes(1);
});

it("counts matches without exposing Jira data or treating absence as proof", async () => {
  const results = [{ state: "FOUND", externalEntityId: "private" }, { state: "MULTIPLE" }, { state: "PROVEN_ABSENT" }, { state: "UNKNOWN" }];
  expect(await helpers.summarizeLookups(results, async (item) => item)).toEqual({ found: 1, multiple: 1, unconfirmed: 2 });
  expect(await helpers.summarizeLookups([1], async () => { throw new Error("private"); })).toEqual({ found: 0, multiple: 0, unconfirmed: 1 });
  await expect(helpers.summarizeLookups(Array.from({ length: 21 }), async () => ({}))).rejects.toThrow();
});
