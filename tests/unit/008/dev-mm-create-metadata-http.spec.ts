import { expect, it, vi } from "vitest";

import { createDevMmCreateMetadataHttp } from "../../../packages/runtime-composition/src/jira/dev-mm-create-metadata-http.ts";

const target = { projectId: "123", projectKey: "TEST", issueTypeId: "456" };
const endpoint = "https://tasks.sberdevices.ru";

it("requests only configured Jira creation metadata and returns live priorities", async () => {
  const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ projects: [
    { id: "123", key: "TEST", issuetypes: [{ id: "456", fields: { priority: { allowedValues: [{ id: "7", name: "High" }] } } }] },
  ] }), { status: 200 }));
  const read = createDevMmCreateMetadataHttp({ endpoint, transport, target });
  await expect(read()).resolves.toEqual({ projectKey: "TEST", priorities: [{ id: "7", name: "High" }] });
  const url = transport.mock.calls[0]![0] as URL;
  expect(url.origin + url.pathname).toBe(`${endpoint}/rest/api/2/issue/createmeta`);
  expect(Object.fromEntries(url.searchParams)).toEqual({ projectIds: "123", issuetypeIds: "456", expand: "projects.issuetypes.fields" });
  expect(transport.mock.calls[0]![1]).toEqual(expect.objectContaining({ method: "GET", redirect: "error" }));
});

it("rejects invalid targets and unavailable or mismatched metadata", async () => {
  const transport = vi.fn<typeof fetch>();
  expect(() => createDevMmCreateMetadataHttp({ endpoint: "https://other.invalid", transport, target })).toThrow();
  expect(() => createDevMmCreateMetadataHttp({ endpoint, transport, target: { ...target, projectId: "1&x=2" } })).toThrow();
  const read = createDevMmCreateMetadataHttp({ endpoint, transport, target });
  transport.mockResolvedValueOnce(new Response("error", { status: 503 }));
  await expect(read()).rejects.toThrow("METADATA_UNAVAILABLE");
  transport.mockResolvedValueOnce(new Response("{}", { status: 200 }));
  await expect(read()).rejects.toThrow("METADATA_INVALID");
  transport.mockResolvedValueOnce(new Response(JSON.stringify({ projects: [
    { id: "123", key: "OTHER", issuetypes: [{ id: "456", fields: { priority: { allowedValues: [{ id: "7", name: "High" }] } } }] },
  ] }), { status: 200 }));
  await expect(read()).rejects.toThrow("METADATA_INVALID");
});
