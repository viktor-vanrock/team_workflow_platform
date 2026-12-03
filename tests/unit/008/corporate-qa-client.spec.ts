import { createRequire } from "node:module";

import { describe, expect, it, vi } from "vitest";

import { CorporateQaClient } from "../../../apps/web/src/workspace/corporate-qa-client.ts";
import { CorporateQaError } from "../../../apps/web/src/workspace/corporate-qa-error.tsx";

const requireWeb = createRequire(new URL("../../../apps/web/package.json", import.meta.url));
const { createElement } = requireWeb("react") as {
  createElement: (component: typeof CorporateQaError, props: { error: unknown }) => unknown;
};
const { renderToStaticMarkup } = requireWeb("react-dom/server") as {
  renderToStaticMarkup: (element: unknown) => string;
};

describe("corporate QA client", () => {
  it("sends cookie credentials and CSRF only on writes", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response("{}"));
    const client = new CorporateQaClient(() => "csrf", vi.fn(), fetcher);
    await client.request("/qa-api/test", {
      headers: { authorization: "Bearer forbidden", "x-csrf-token": "old" },
    });
    await client.request("/qa-api/test", { method: "POST" });
    const read = fetcher.mock.calls[0]![1] as RequestInit;
    const write = fetcher.mock.calls[1]![1] as RequestInit;
    expect(read.credentials).toBe("same-origin");
    expect(new Headers(read.headers).has("authorization")).toBe(false);
    expect(new Headers(read.headers).has("x-csrf-token")).toBe(false);
    expect(new Headers(write.headers).get("x-csrf-token")).toBe("csrf");
  });
  it("shows the access-denied message on 403", async () => {
    const client = new CorporateQaClient(
      () => "csrf",
      vi.fn(),
      vi.fn().mockResolvedValue(new Response(null, { status: 403 })),
    );
    const error = await client.request("/qa-api/test").catch((value: unknown) => value);
    expect(error).toBeInstanceOf(Error);
    expect(renderToStaticMarkup(createElement(CorporateQaError, { error }))).toContain(
      "Нет доступа к этому действию",
    );
  });
  it("requests login once when the session expires", async () => {
    const login = vi.fn();
    const client = new CorporateQaClient(
      () => "csrf",
      login,
      vi.fn().mockResolvedValue(new Response(null, { status: 401 })),
    );
    await expect(client.request("/qa-api/test")).rejects.toThrow("Сессия закончилась");
    await expect(client.request("/qa-api/test")).rejects.toThrow();
    expect(login).toHaveBeenCalledOnce();
  });
  it("loads project access from the server", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ items: [{ id: "p", key: "QA" }] }))
      .mockResolvedValueOnce(Response.json({ projectId: "p", permissions: ["work-item.read"] }));
    const client = new CorporateQaClient(() => "csrf", vi.fn(), fetcher);
    expect(await client.projects("w")).toEqual([
      { projectId: "p", projectKey: "QA", permissions: ["work-item.read"] },
    ]);
    expect(fetcher.mock.calls[0]![0]).toBe("/api/v1/workspaces/w/projects?limit=100");
    expect(fetcher.mock.calls[1]![0]).toBe("/api/v1/workspaces/w/projects/p/qa-permissions");
  });
});
