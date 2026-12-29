import { expect, it, vi } from "vitest";

import { createDevMmCreateUserHttp } from "../../../packages/runtime-composition/src/jira/dev-mm-create-user-http.ts";

it("checks only an exact active Jira login through the pinned read-only route", async () => {
  const transport = vi.fn().mockResolvedValue(new Response(JSON.stringify({ name: "avivashkin", active: true })));
  const lookup = createDevMmCreateUserHttp({ endpoint: "https://tasks.sberdevices.ru", transport });
  expect(await lookup("avivashkin")).toBe(true);
  const [url, options] = transport.mock.calls[0]! as [URL, RequestInit];
  expect(url.origin + url.pathname).toBe("https://tasks.sberdevices.ru/rest/api/2/user");
  expect([...url.searchParams.entries()]).toEqual([["username", "avivashkin"]]);
  expect(options).toMatchObject({ method: "GET", redirect: "error" });
});

it("does not accept inactive, missing or different users", async () => {
  const transport = vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({ name: "ivan", active: false })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ name: "other", active: true })))
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  const lookup = createDevMmCreateUserHttp({ endpoint: "https://tasks.sberdevices.ru", transport });
  for (let index = 0; index < 3; index++) expect(await lookup("ivan")).toBe(false);
});

it("rejects invalid input, malformed responses and upstream failures", async () => {
  const transport = vi.fn().mockResolvedValueOnce(new Response("{}"))
    .mockResolvedValueOnce(new Response(null, { status: 403 }));
  expect(() => createDevMmCreateUserHttp({ endpoint: "https://other.invalid", transport })).toThrow();
  const lookup = createDevMmCreateUserHttp({ endpoint: "https://tasks.sberdevices.ru", transport });
  await expect(lookup("ivan&x=1")).rejects.toThrow("DEV_MM_JIRA_USER_INPUT_INVALID");
  await expect(lookup("ivan")).rejects.toThrow("DEV_MM_JIRA_USER_RESPONSE_INVALID");
  await expect(lookup("ivan")).rejects.toThrow("DEV_MM_JIRA_USER_UNAVAILABLE");
});
