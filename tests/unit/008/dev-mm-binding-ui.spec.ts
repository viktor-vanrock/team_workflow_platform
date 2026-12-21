import { createRequire } from "node:module";

import { afterAll, afterEach, expect, it, vi } from "vitest";

import { DevMmBindingPage } from "../../../apps/web/src/workspace/dev-mm-binding.tsx";

vi.mock("../../../apps/web/src/routes/pilot/pilot-client.ts", () => ({
  PilotBrowserClient: class {
    async session() {
      return { principalId: "principal", subject: "subject", csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00Z" };
    }
  },
}));

const requireWeb = createRequire(new URL("../../../apps/web/package.json", import.meta.url));
const { JSDOM } = requireWeb("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis };
};
const token = "A".repeat(43);
const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: `https://workflow-platform.dev.sberdevices.ru/dev/mm-binding#token=${token}`,
});
vi.stubGlobal("window", dom.window);
vi.stubGlobal("document", dom.window.document);
vi.stubGlobal("navigator", dom.window.navigator);
vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
const { createElement } = requireWeb("react") as {
  createElement: (component: unknown, props: object) => unknown;
};
const { render, cleanup, fireEvent, waitFor } = requireWeb("@testing-library/react") as {
  render: (element: unknown) => {
    container: HTMLElement;
    getByText: (text: string) => HTMLElement;
    getByLabelText: (text: string) => HTMLElement;
  };
  cleanup: () => void;
  fireEvent: { click: (element: HTMLElement) => void; change: (element: HTMLElement, event: object) => void };
  waitFor: (assertion: () => void) => Promise<void>;
};
afterEach(cleanup);
afterAll(() => {
  dom.window.close();
  vi.unstubAllGlobals();
});

it("removes the token from the address and submits it only with CSRF to the fixed endpoint", async () => {
  const fetcher = vi.fn(async () => Response.json({ status: "OK" }));
  vi.stubGlobal("fetch", fetcher);
  const view = render(createElement(DevMmBindingPage, {}));
  await waitFor(() => expect(view.getByLabelText("Код")).toBeTruthy());
  expect(window.location.hash).toBe("");
  expect(view.container.textContent).not.toContain(token);
  fireEvent.change(view.getByLabelText("Код"), { target: { value: "12345678" } });
  fireEvent.click(view.getByText("Привязать"));
  await waitFor(() => expect(view.getByText("Аккаунт привязан. Привязка не выдаёт права в AWP.")).toBeTruthy());
  expect(fetcher).toHaveBeenCalledOnce();
  const [url, options] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe("/api/v1/dev/mm-binding/consume");
  expect(options.headers).toMatchObject({ "x-csrf-token": "csrf" });
  expect(JSON.parse(String(options.body))).toEqual({ token, code: "12345678" });
});
