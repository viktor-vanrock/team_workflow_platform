import { createRequire } from "node:module";

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { OwnQaDrafts } from "../../../apps/web/src/workspace/own-qa-drafts.tsx";

const requireWeb = createRequire(new URL("../../../apps/web/package.json", import.meta.url));
const { JSDOM } = requireWeb("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis };
};
const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "https://example.test/",
});
vi.stubGlobal("window", dom.window);
vi.stubGlobal("document", dom.window.document);
vi.stubGlobal("navigator", dom.window.navigator);
vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
  setTimeout(() => callback(performance.now()), 0),
);
vi.stubGlobal("cancelAnimationFrame", (handle: ReturnType<typeof setTimeout>) =>
  clearTimeout(handle),
);
const { createElement } = requireWeb("react") as {
  createElement: (component: unknown, props: object) => unknown;
};
const { render, cleanup, fireEvent, waitFor } = requireWeb("@testing-library/react") as {
  render: (element: unknown) => {
    getByText: (text: string) => HTMLElement;
    queryByText: (text: string) => HTMLElement | null;
  };
  cleanup: () => void;
  fireEvent: { click: (element: HTMLElement) => void };
  waitFor: (assertion: () => void, options?: { timeout?: number }) => Promise<void>;
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await new Promise((resolve) => {
    setTimeout(resolve, 100);
  });
  dom.window.close();
  vi.unstubAllGlobals();
});

describe("own QA draft status timeout", () => {
  it.each([
    [
      null,
      "Команда не найдена больше 90 секунд. Проверьте статус или обратитесь к администратору; повторное создание не требуется.",
    ],
    [
      "command",
      "Состояние не меняется или недоступно больше 90 секунд. Проверьте статус или обратитесь к администратору; повторное создание не требуется.",
    ],
  ])(
    "offers status-only checking when command is %s",
    async (commandId, reason) => {
      let now = 1_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const request = vi.fn(async (path: string, init?: RequestInit) => {
        if (init?.method === "POST") return Response.json({}, { status: 202 });
        if (path.endsWith("qa-status"))
          return Response.json({
            state: "DRAFT",
            command_id: commandId,
            command_state: commandId ? "DISPATCHED" : null,
          });
        return Response.json({
          items: [{ draftId: "draft", title: "Запрос", createdAt: "2026-01-01T00:00:00Z" }],
        });
      });
      const view = render(
        createElement(OwnQaDrafts, {
          apiUrl: "",
          accessToken: "token",
          workspaceId: "w",
          projects: [{ projectId: "p", projectKey: "QA", permissions: ["work-item.read"] }],
          request,
          navigate: vi.fn(),
        }),
      );
      if (!commandId) {
        await waitFor(() =>
          expect((view.getByText("Подтвердить") as HTMLButtonElement).disabled).toBe(false),
        );
        fireEvent.click(view.getByText("Подтвердить"));
      }
      await waitFor(() => expect(view.getByText("Ожидает подтверждения")).toBeTruthy());
      now += 91_000;
      await waitFor(() => expect(view.getByText(reason)).toBeTruthy(), { timeout: 5_000 });
      expect(view.queryByText("Подтвердить")).toBeNull();
      const before = request.mock.calls.filter(([path]) => path.endsWith("qa-status")).length;
      fireEvent.click(view.getByText("Проверить статус"));
      await waitFor(() =>
        expect(
          request.mock.calls.filter(([path]) => path.endsWith("qa-status")).length,
        ).toBeGreaterThan(before),
      );
      expect(request.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(
        commandId ? 0 : 1,
      );
    },
    10_000,
  );
});
