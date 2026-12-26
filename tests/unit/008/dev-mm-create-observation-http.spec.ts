import { expect, it, vi } from "vitest";

import { createDevMmCreatedIssueVerifier } from "../../../packages/runtime-composition/src/jira/dev-mm-create-observation-http.ts";

it("reads back only the expected issue and the fields needed for verification", async () => {
  const fields = { project: { id: "1" }, issuetype: { id: "2" }, priority: { id: "3" },
    summary: "Title", description: "Description", assignee: null, labels: ["awp"], customfield_42: { id: "4" } };
  const draft = { projectKey: "TEST", fields };
  const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ key: "TEST-7",
    fields: { ...fields, project: { ...fields.project, key: "TEST" } } }), { status: 200 }));
  const verify = createDevMmCreatedIssueVerifier({ endpoint: "https://jira.example", transport });
  expect(await verify(draft, "TEST-7")).toBe(true);
  const url = transport.mock.calls[0]![0] as URL;
  expect(url.pathname).toBe("/rest/api/2/issue/TEST-7");
  expect(url.searchParams.get("fields")).toContain("customfield_42");
  expect(await verify(draft, "OTHER-7")).toBe(false);
  expect(transport).toHaveBeenCalledOnce();
  transport.mockResolvedValueOnce(new Response("failure", { status: 503 }));
  expect(await verify(draft, "TEST-7")).toBe(false);
});
