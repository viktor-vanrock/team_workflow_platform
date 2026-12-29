import { expect, it, vi } from "vitest";

import { createDevMmAssignHttp, createDevMmAssignmentReader, createDevMmAssignmentVerifier } from "../../../packages/runtime-composition/src/jira/dev-mm-assign-http.ts";

it("writes only a Jira Server username to a pinned issue assignment endpoint", async () => {
  const transport = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
  const assign = createDevMmAssignHttp({ endpoint: "https://tasks.sberdevices.ru", transport });
  expect(await assign({ issueKey: "RNDB2C-2387", login: "avivashkin" })).toBe("ACCEPTED");
  const [url, options] = transport.mock.calls[0]! as [URL, RequestInit];
  expect(url.href).toBe("https://tasks.sberdevices.ru/rest/api/2/issue/RNDB2C-2387/assignee");
  expect(options).toMatchObject({ method: "PUT", redirect: "error", body: '{"name":"avivashkin"}' });
});

it("refuses out-of-scope input before making any request", async () => {
  const transport = vi.fn();
  expect(() => createDevMmAssignHttp({ endpoint: "https://other.invalid", transport })).toThrow();
  const assign = createDevMmAssignHttp({ endpoint: "https://tasks.sberdevices.ru", transport });
  for (const request of [{ issueKey: "OTHER-1", login: "ivan" }, { issueKey: "RNDB2C-1/other", login: "ivan" },
    { issueKey: "RNDB2C-1", login: "../ivan" }])
    await expect(assign(request)).rejects.toThrow("DEV_MM_JIRA_ASSIGN_INPUT_INVALID");
  expect(transport).not.toHaveBeenCalled();
});

it("does not retry uncertain network outcomes", async () => {
  const transport = vi.fn().mockRejectedValueOnce(new Error("lost response"))
    .mockResolvedValueOnce(new Response(null, { status: 500 }))
    .mockResolvedValueOnce(new Response(null, { status: 403 }));
  const assign = createDevMmAssignHttp({ endpoint: "https://tasks.sberdevices.ru", transport });
  const request = { issueKey: "RNDB2C-1", login: "ivan" };
  expect(await assign(request)).toBe("AMBIGUOUS");
  expect(await assign(request)).toBe("AMBIGUOUS");
  expect(await assign(request)).toBe("REJECTED");
  expect(transport).toHaveBeenCalledTimes(3);
});

it("verifies the exact issue, project, awp label and assignee after the write", async () => {
  const issue = { key: "RNDB2C-1", fields: { project: { key: "RNDB2C" }, labels: ["awp"], assignee: { name: "ivan" } } };
  const transport = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(issue)))
    .mockResolvedValueOnce(new Response(JSON.stringify({ ...issue, fields: { ...issue.fields, labels: [] } })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ ...issue, fields: { ...issue.fields, assignee: { name: "other" } } })))
    .mockRejectedValueOnce(new Error("unavailable"));
  const verify = createDevMmAssignmentVerifier({ endpoint: "https://tasks.sberdevices.ru", transport });
  const request = { issueKey: "RNDB2C-1", login: "ivan" };
  expect(await verify(request)).toBe(true);
  for (let index = 0; index < 3; index++) expect(await verify(request)).toBe(false);
  const [url, options] = transport.mock.calls[0]! as [URL, RequestInit];
  expect(url.pathname).toBe("/rest/api/2/issue/RNDB2C-1");
  expect(url.searchParams.get("fields")).toBe("project,labels,assignee");
  expect(options.method).toBe("GET");
});

it("reads only an in-scope issue with a valid current assignee for a preview", async () => {
  const issue = { key: "RNDB2C-1", fields: { project: { key: "RNDB2C" }, labels: ["awp"],
    summary: "Task", assignee: { name: "ivan" } } };
  const transport = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(issue)))
    .mockResolvedValueOnce(new Response(JSON.stringify({ ...issue, fields: { ...issue.fields, assignee: null } })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ ...issue, fields: { ...issue.fields, labels: [] } })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ ...issue, fields: { ...issue.fields, assignee: {} } })))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  const read = createDevMmAssignmentReader({ endpoint: "https://tasks.sberdevices.ru", transport });
  await expect(read("RNDB2C-1")).resolves.toEqual({ issueKey: "RNDB2C-1", summary: "Task", assignee: "ivan" });
  await expect(read("RNDB2C-1")).resolves.toEqual({ issueKey: "RNDB2C-1", summary: "Task", assignee: null });
  await expect(read("RNDB2C-1")).resolves.toBeNull();
  await expect(read("RNDB2C-1")).rejects.toThrow("DEV_MM_JIRA_ASSIGN_READ_INVALID");
  await expect(read("RNDB2C-1")).rejects.toThrow("DEV_MM_JIRA_ASSIGN_READ_UNAVAILABLE");
  await expect(read("OTHER-1")).rejects.toThrow("DEV_MM_JIRA_ASSIGN_INPUT_INVALID");
});
