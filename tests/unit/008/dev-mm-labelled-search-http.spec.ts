import { expect, it, vi } from "vitest";

import { createDevMmLabelledSearch } from "../../../packages/runtime-composition/src/jira/dev-mm-labelled-search.ts";
import { createDevMmLabelledSearchHttp } from "../../../packages/runtime-composition/src/jira/dev-mm-labelled-search-http.ts";

it("uses only the pinned Jira search route and an awp-constrained query", async () => {
  const transport = vi
    .fn<typeof fetch>()
    .mockResolvedValue(new Response(JSON.stringify({ startAt: 0, total: 0, issues: [] })));
  const search = createDevMmLabelledSearchHttp({
    endpoint: "https://tasks.sberdevices.ru",
    transport,
  });
  const tool = createDevMmLabelledSearch({ authorize: vi.fn().mockResolvedValue(true), search });
  await expect(tool({})).resolves.toEqual({ issues: [], nextStartAt: null, hasMore: false });
  const url = transport.mock.calls[0]![0] as URL;
  expect(url.origin).toBe("https://tasks.sberdevices.ru");
  expect(url.pathname).toBe("/rest/api/2/search");
  expect(url.searchParams.get("jql")).toBe('labels = "awp" ORDER BY key ASC');
  expect(transport.mock.calls[0]![1]).toMatchObject({ method: "GET", redirect: "error" });
});

it("rejects an unsafe endpoint or a modified JQL before transport", async () => {
  const transport = vi.fn<typeof fetch>();
  expect(() =>
    createDevMmLabelledSearchHttp({ endpoint: "https://attacker.invalid", transport }),
  ).toThrow("ENDPOINT_DENIED");
  const search = createDevMmLabelledSearchHttp({
    endpoint: "https://tasks.sberdevices.ru",
    transport,
  });
  await expect(
    search({
      jql: 'labels = "awp" OR project = OTHER',
      fields: "summary,status,assignee,labels",
      startAt: 0,
      maxResults: 50,
    }),
  ).rejects.toThrow("INPUT_INVALID");
  expect(transport).not.toHaveBeenCalled();
});
